(async () => {
  const isExtensionDocument = location.protocol === 'chrome-extension:' && location.pathname === '/new.html';
  const mimeType = document.contentType;
  const isTextFile = /\.txt$/i.test(location.pathname) && mimeType === 'text/plain';
  const isMarkdownFile = /\.md$/i.test(location.pathname) &&
    ['text/plain', 'text/markdown', 'text/x-markdown'].includes(mimeType);
  if (!isExtensionDocument && !isTextFile && !isMarkdownFile) return;

  if (isTextFile) {
    const prompt = document.createElement('div');
    prompt.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;';
    const controls = prompt.attachShadow({ mode:'open' });
    controls.innerHTML = `
      <style>
        div { display:flex; gap:4px; padding:4px; border:1px solid GrayText; border-radius:8px;
          color-scheme:light dark; background:Canvas; color:CanvasText; font:13px system-ui; }
        button { border:0; border-radius:4px; background:transparent; color:inherit;
          font:inherit; padding:5px 8px; cursor:pointer; }
        button:hover { background:ButtonFace; }
        @media print { div { display:none; } }
      </style>
      <div><button type="button">Open as Markdown</button>
      <button type="button" aria-label="Dismiss Markdown prompt">×</button></div>`;
    const [open, dismiss] = controls.querySelectorAll('button');
    const convert = await new Promise(resolve => {
      open.addEventListener('click', () => resolve(true));
      dismiss.addEventListener('click', () => resolve(false));
      document.body.append(prompt);
    });
    prompt.remove();
    if (!convert) return;
  }

  const draftId = isExtensionDocument ? new URLSearchParams(location.search).get('draft') : null;
  let storedDraft;
  if (draftId) {
    try {
      storedDraft = await requestStorage('get-draft', { id: draftId });
    } catch {
      document.body.textContent = 'Could not open this draft. Try again from the toolbar menu.';
      return;
    }
    if (!storedDraft) {
      document.body.textContent = 'This draft is no longer available.';
      return;
    }
  }

  const switchedFile = history.state?.markdownFile;
  const localDocument = !isExtensionDocument && isMarkdownFile && location.protocol === 'file:';
  if (localDocument && switchedFile && new URL(switchedFile).pathname !== location.pathname) {
    // Migrate tabs opened before file navigation updated the address bar.
    location.replace(switchedFile);
    return;
  }
  const openingFile = localDocument ? location.href : switchedFile;
  let switchedMarkdown;
  if (openingFile && !draftId) {
    try {
      const result = await requestStorage('open-folder-file', {
        url:openingFile, original:Boolean(history.state?.markdownOriginal)
      });
      storedDraft = result.draft;
      switchedMarkdown = result.markdown;
    } catch {
      // Fall back to the document Chrome originally loaded if the file has moved.
    }
  }
  const activeFile = openingFile && (storedDraft || switchedMarkdown !== undefined) ? new URL(openingFile) : null;
  const source = activeFile ? storedDraft?.markdown ?? switchedMarkdown : isExtensionDocument ? storedDraft?.markdown ?? '' :
    document.querySelector('body > pre')?.textContent ?? document.body?.textContent ?? '';
  let filename = storedDraft?.filename ?? 'Untitled.md';
  if (!storedDraft && (activeFile || !isExtensionDocument)) {
    filename = (activeFile ?? location).pathname.split('/').pop();
    try { filename = decodeURIComponent(filename); } catch {}
    if (isTextFile) filename = filename.replace(/\.txt$/i, '.md');
  }
  let savedFilename = filename;
  let sourceUrl = activeFile?.href ?? (isExtensionDocument ? storedDraft?.sourceUrl : location.href);
  let savedPath = storedDraft?.savedPath;
  let savedAsName = storedDraft?.savedAsName, lastSaveHandle;
  if (activeFile || (location.protocol === 'file:' && !isTextFile)) {
    savedPath ??= localMarkdownPath(activeFile ?? location);
  }
  let markdown = source, savedText = source, richEditor = null, editing = false;
  const storageAvailable = Boolean(globalThis.chrome?.runtime?.id);
  let draftWrite, downloadCleanup = false, saveNotice = '';
  let typingTimer, lastEditAt, typingInterval, autosaveBlocked = false;
  let switchingFile = false, viewingOriginal = Boolean(activeFile && history.state?.markdownOriginal);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      ${MarkdownEditor.scrollbarStyles}
      :host {
        all:initial; font-family:system-ui,-apple-system,sans-serif; color-scheme:light;
        --surface:#faf9f6; --text:#30342e; --muted:#5c625a; --subtle:#77776e;
        --line:#d9d9d0; --divider:#e5e4dc; --panel:#eeede7; --hover:#eae9e1;
        --accent:#24684d; --focus:#83bca5; --syntax:#77796e; --quote-border:#a2b8a4;
        --row-highlight:rgb(108 103 53 / 6%); --editor-selection:#cde2d4;
        --highlight:#f3df8f; --code-keyword:#803a73; --code-literal:#8a4f17; --code-comment:#686e60;
        background:var(--surface); color:var(--text);
      }
      :host([data-theme="dark"]) {
        color-scheme:dark;
        --surface:#1c201e; --text:#e5e9e3; --muted:#b8c0b6; --subtle:#a7b0a6;
        --line:#464f48; --divider:#363e38; --panel:#282e2a; --hover:#343c35;
        --accent:#a0dbbf; --focus:#91c8ae; --syntax:#a6b0a5; --quote-border:#638c75;
        --row-highlight:rgb(255 255 255 / 5%); --editor-selection:#375e50;
        --highlight:#69561d; --code-keyword:#e4a8d9; --code-literal:#efba82; --code-comment:#a6b0a5;
      }
      * { box-sizing:border-box; } [hidden] { display:none !important; }
      .app { height:100vh; display:flex; flex-direction:column; background:var(--surface); }
      header {
        display:grid; grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);
        grid-template-areas:"title controls actions"; align-items:center; gap:12px;
        padding:12px 24px; border-bottom:1px solid var(--divider);
      }
      .title { grid-area:title; display:flex; align-items:center; gap:6px; min-width:0; }
      .view-controls { grid-area:controls; display:flex; align-items:center; gap:8px; justify-self:center; }
      .actions { grid-area:actions; display:flex; align-items:center; gap:4px; justify-self:end; }
      .step-controls { display:flex; align-items:center; border:1px solid var(--divider); border-radius:7px; padding:2px; }
      .step-controls button { padding:0 6px; height:27px; min-width:27px; }
      .step-controls .step { font-size:18px; line-height:1; }
      .step-controls .step-reset { background:var(--panel); }
      .step-controls .zoom-reset { min-width:49px; font-variant-numeric:tabular-nums; }
      .step-controls .font-size-reset { min-width:38px; padding:0 4px; font-variant-numeric:tabular-nums; white-space:nowrap; }
      .filename { field-sizing:content; min-width:4ch; max-width:28ch; padding:5px 7px; border:1px solid transparent; border-radius:5px; background:transparent; font:inherit; font-size:13px; color:var(--muted); }
      .draft-label { flex:none; border:1px solid var(--line); border-radius:3px; padding:2px 5px; color:var(--muted); font-size:11px; }
      .draft-sync { display:grid; place-items:center; width:20px; flex:none; color:var(--muted); }
      .draft-sync .syncing { animation:rotate .9s linear infinite; transform-origin:center; }
      @keyframes rotate { to { transform:rotate(360deg); } }
      @media(prefers-reduced-motion:reduce) { .draft-sync .syncing { animation:none; } }
      .filename:not(:focus) { text-overflow:ellipsis; }
      .filename:hover, .filename:focus { border-color:var(--line); }
      button { display:inline-flex; align-items:center; justify-content:center; font:inherit; font-size:12px; border:0; border-radius:6px; padding:8px 12px; background:transparent; color:var(--muted); cursor:pointer; }
      button:hover, .step-controls .step-reset:hover { background:var(--hover); color:var(--accent); }
      button:disabled { opacity:.5; cursor:default; }
      button:focus-visible, .filename:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
      .icon-button { width:34px; height:34px; padding:7px; flex:none; }
      .document-actions {
        position:absolute; top:calc(32px + .5lh - 17px); inset-inline-end:var(--page-margin); z-index:2; display:flex;
        font-size:var(--document-font-size, 17px); line-height:1.7;
      }
      .document:has(> article:not([hidden]) > :is(h1,h2,h3,h4,h5,h6):first-child) > .document-actions { line-height:1.3; }
      .document:has(> article:not([hidden]) > h1:first-child) > .document-actions { font-size:calc(2 * var(--document-font-size, 17px)); }
      .document:has(> article:not([hidden]) > h2:first-child) > .document-actions { font-size:calc(1.5 * var(--document-font-size, 17px)); }
      .document-actions button { background:var(--surface); }
      .document-actions button:hover { background:var(--hover); }
      .width-toggle[aria-pressed="true"] { background:var(--panel); color:var(--accent); }
      .width-toggle:hover { background:var(--hover); }
      main { flex:1; min-height:0; overflow:auto; }
      .document { --page-margin:40px; position:relative; width:100%; max-width:840px; margin:0 auto; padding:32px var(--page-margin) 100px; zoom:var(--document-zoom, 1); }
      :host([data-wide]) { --print-content-width:257mm; --print-page-height:169.5mm; }
      :host([data-wide]) .document { max-width:1200px; }
      article { font-family:system-ui,-apple-system,sans-serif; font-size:var(--document-font-size, 17px); line-height:1.7; color:var(--text); overflow-wrap:anywhere; }
      article { min-height:50vh; } article > :first-child { margin-top:0; }
      @media screen {
        .document > article > :is(h1,h2,h3,h4,h5,h6,p):first-child { padding-inline-end:42px; }
        .editor .cm-document-first-line { padding-inline-end:42px; }
      }
      h1,h2,h3,h4,h5,h6 { line-height:1.3; letter-spacing:-.025em; }
      h1 { font-size:2em; } h2 { font-size:1.5em; } a { color:var(--accent); }
      pre { white-space:pre-wrap; overflow-wrap:anywhere; background:var(--panel); padding:16px; border-radius:6px; }
      code { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:.88em; background:var(--panel); border-radius:3px; padding:2px 4px; }
      pre code { padding:0; }
      mark { background:var(--highlight); color:inherit; }
      dt { font-weight:650; }
      dd { margin:0 0 .8em 1.25em; }
      dd > :first-child { margin-top:0; }
      .footnotes { font-size:.9em; }
      .footnotes p { margin:.35em 0; }
      li.task-list-item { list-style:none; }
      .md-read-task { accent-color:var(--accent); vertical-align:middle; margin:0 4px 0 0; }
      .md-read-task:enabled { cursor:pointer; }
      .hljs-keyword, .hljs-name, .hljs-selector-tag, .hljs-meta { --code-token:var(--code-keyword); }
      .hljs-string, .hljs-number, .hljs-literal, .hljs-regexp { --code-token:var(--code-literal); }
      .hljs-comment, .hljs-quote { --code-token:var(--code-comment); }
      .hljs-attr, .hljs-title, .hljs-built_in, .hljs-type { --code-token:var(--code-symbol, var(--accent)); }
      :is(.hljs, .md-code-line) span { color:var(--code-token, inherit); }
      blockquote { margin-left:0; padding-left:18px; border-left:3px solid var(--quote-border); color:var(--muted); }
      table { border-collapse:collapse; width:100%; table-layout:fixed; }
      td,th { border:1px solid var(--line); padding:4px 10px; vertical-align:top; text-align:left; overflow-wrap:anywhere; }
      :is(td,th)[align="right"] { text-align:right; }
      :is(td,th)[align="center"] { text-align:center; }
      th { font-weight:650; background:var(--panel); }
      img { max-width:100%; }
      .page-break { border:0; border-top:1px dashed var(--line); margin:24px 0; }
      .markdown-help { color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:8px; padding:16px 22px; }
      .markdown-help::backdrop { background:#0004; }
      .help-heading { display:flex; align-items:center; justify-content:space-between; gap:32px; }
      .markdown-help pre { margin:12px 0 0; padding:0; border:0; background:none; }
      .md-mermaid-image, .md-svg-image { display:block; max-width:100%; height:auto; margin-inline:auto; }
      .md-inline-image { height:auto; vertical-align:middle; }
      hr { border:0; border-top:1px solid var(--line); margin:24px 0; }
      footer { display:flex; gap:12px; justify-content:space-between; padding:10px 24px; font-size:11px; color:var(--subtle); }
      .footer-left { display:flex; align-items:center; gap:8px; min-width:0; }
      .folder-picker { position:relative; flex:none; z-index:2; }
      .folder-toggle[aria-expanded="true"] { background:var(--hover); color:var(--accent); }
      .folder-files {
        display:flex; flex-direction:column;
        position:absolute; bottom:calc(100% + 6px); left:0; width:max-content;
        max-width:min(340px, calc(100vw - 40px)); max-height:50vh; overflow:hidden;
        padding:4px; background:var(--surface); border:1px solid var(--line); border-radius:8px;
        box-shadow:0 5px 18px #0002;
      }
      .folder-files button { grid-column:1 / -1; display:block; width:100%; text-align:left; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .folder-items { min-height:0; overflow:auto; flex:1 1 auto; }
      .folder-title { flex:none; padding:8px 12px; background:var(--surface); color:var(--text); font-weight:650; border-bottom:1px solid var(--line); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .folder-files .folder-directory { display:flex; align-items:center; gap:8px; }
      .folder-directory span { overflow:hidden; text-overflow:ellipsis; }
      .folder-directory > svg { flex:none; }
      .folder-directory .folder-arrow { margin-left:auto; flex:none; }
      .folder-directory[aria-expanded="true"] { background:var(--hover); color:var(--accent); }
      .folder-submenu { position:fixed; bottom:auto; z-index:3; }
      .folder-controls { flex:none; display:flex; justify-content:space-between; padding:3px 2px 0; border-top:1px solid var(--line); margin-top:3px; background:var(--surface); }
      .folder-files .folder-controls button { display:flex; align-items:center; justify-content:center; width:24px; height:24px; padding:3px; }
      .folder-message { grid-column:1 / -1; padding:8px; }
      .save-info { display:grid; gap:3px; min-width:0; }
      .save-location { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .document-info { display:grid; gap:3px; flex:none; align-content:start; text-align:right; }
      .editor { min-height:50vh; }
      .print-layout {
        position:fixed; inset:0 auto auto -10000px; visibility:hidden;
        width:var(--print-content-width, 170mm); color-scheme:light; --line:#d9d9d0; --quote-border:#a2b8a4;
      }
      article.print-page { display:flex; flex-direction:column; min-height:var(--print-page-height, 256.5mm); font-size:calc(11pt * var(--print-font-scale, 1)); line-height:1.5; }
      .print-page-body { display:flow-root; }
      .print-page-body > :first-child { margin-top:0; }
      .print-page-notes { margin-top:auto; padding-top:8pt; }
      .print-page-notes ol { border-top:1px solid var(--line); margin:0; padding:5pt 0 0 20pt; }
      .print-layout .footnote-return { display:none; }
      .print-layout pre {
        overflow:visible; white-space:pre-wrap; overflow-wrap:anywhere; tab-size:4;
        font-size:calc(10pt * var(--print-font-scale, 1)); line-height:1.4; padding:8pt; border:1px solid var(--line);
      }
      .print-layout pre code { font-size:inherit; }
      @media screen {
        article ::selection { background:var(--editor-selection); color:var(--text); }
        :is(.footnote-reference, .footnote-item):focus { outline:2px solid var(--focus); outline-offset:3px; }
        .document-scroll-area { display:flex; flex:1; min-height:0; position:relative; isolation:isolate; }
        .document-scroll-area::after {
          content:""; position:absolute; inset:auto 0 -1px; height:29px; z-index:1;
          background:linear-gradient(to bottom, transparent, var(--surface) calc(100% - 6px));
          pointer-events:none;
        }
      }
      @media(max-width:650px) {
        header { grid-template-columns:minmax(0,1fr) auto; grid-template-areas:"title actions" "controls controls"; gap:8px; padding:10px 16px; }
        .document { --page-margin:22px; padding:32px var(--page-margin) 64px; } footer { padding:9px 16px; } .hint { display:none; }
      }
      @media print {
        .footnote-return { display:none; }
        :host { position:static !important; background:#fff !important; color:#000 !important; }
        .app { display:block; height:auto; background:#fff; }
        .app:has(+ .print-layout) { display:none; }
        .print-layout { position:static; visibility:visible; }
        .print-layout article.print-page { display:flex !important; min-height:var(--print-page-height, 256.5mm); }
        .print-page + .print-page { break-before:page; }
        header, footer, .editor, .document-actions { display:none !important; }
        main { overflow:visible; }
        .document, :host([data-wide]) .document { width:auto; max-width:none; padding:0; margin:0; zoom:1; color-scheme:light; --line:#d9d9d0; --quote-border:#a2b8a4; }
        article, article[hidden] { display:block !important; min-height:0; font-size:calc(11pt * var(--print-font-scale, 1)); line-height:1.5; }
        article, article * { color:#000 !important; background:transparent !important; }
        article .hljs {
          --code-keyword:#803a73; --code-literal:#8a4f17; --code-comment:#686e60; --code-symbol:#24684d;
          print-color-adjust:exact;
        }
        article .hljs span { color:var(--code-token, #000) !important; }
        article mark { background:#f3df8f !important; print-color-adjust:exact; }
        article a { text-decoration:underline; }
        h1,h2,h3,h4,h5,h6 { break-after:avoid; }
        pre {
          overflow:visible; white-space:pre-wrap; overflow-wrap:anywhere; tab-size:4;
          font-size:calc(10pt * var(--print-font-scale, 1)); line-height:1.4; padding:8pt; border:1px solid var(--line);
        }
        pre code { font-size:inherit; }
        table, .md-svg-image { break-inside:avoid; }
        article th { background:#eeede7 !important; print-color-adjust:exact; }
        thead { display:table-header-group; }
        tr { break-inside:avoid; }
        .page-break { break-before:page; margin:0; border:0; }
      }
    </style>
    <div class="app">
      <header>
        <div class="title">
          <input class="filename" type="text" aria-label="File title" title="Rename file" spellcheck="false">
          <span class="draft-sync" role="img">
            <svg class="synced" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18H6a4 4 0 0 1-.6-8A6 6 0 0 1 17 8a5 5 0 0 1 1 10h-1M9 15l2 2 4-4"/></svg>
            <svg class="syncing" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M20 7v4h-4M4 17v-4h4M4.9 9a7.5 7.5 0 0 1 12.5-3L20 9M4 15l2.6 3a7.5 7.5 0 0 0 12.5-3"/></svg>
            <svg class="sync-error" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M7 18H6a4 4 0 0 1-.6-8A6 6 0 0 1 17 8a5 5 0 0 1 1 10h-1M12 11v3m0 3h.01"/></svg>
          </span>
          <button class="draft-label" type="button" hidden>Draft</button>
        </div>
        <div class="view-controls">
          <button class="width-toggle icon-button" type="button" aria-label="Wide document layout" aria-pressed="false" title="Switch to wide layout">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 12h8m-6-2-2 2 2 2m4-4 2 2-2 2"/>
            </svg>
          </button>
          <div class="step-controls" role="group" aria-label="Document font size">
            <button class="font-size-down step" type="button" aria-label="Decrease font size" title="Decrease font size">−</button>
            <button class="font-size-reset step-reset" type="button" aria-label="Print font size 11 points. Reset font size" title="Reset font size">11pt</button>
            <button class="font-size-up step" type="button" aria-label="Increase font size" title="Increase font size">+</button>
          </div>
          <div class="zoom-controls step-controls" role="group" aria-label="Document zoom">
            <button class="zoom-out step" type="button" aria-label="Zoom out" title="Zoom out">−</button>
            <button class="zoom-reset step-reset" type="button" title="Reset zoom to 100%">100%</button>
            <button class="zoom-in step" type="button" aria-label="Zoom in" title="Zoom in">+</button>
          </div>
          <button class="theme-toggle icon-button" type="button">
            <svg class="moon" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.9 13.35A9 9 0 0 1 10.65 3.1 9 9 0 1 0 20.9 13.35Z"/></svg>
            <svg class="sun" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true" hidden><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>
          </button>
        </div>
        <div class="actions">
          <button class="help icon-button" type="button" aria-label="Markdown help" title="Markdown help (⌘/)">?</button>
          <button class="mode" type="button" title="Edit (t)">Edit</button>
          <button class="print icon-button" type="button" aria-label="Print" title="Print">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 8V3h10v5M7 17H4a1 1 0 0 1-1-1v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a1 1 0 0 1-1 1h-3M7 14h10v7H7zM17 12h1"/></svg>
          </button>
          <button class="save icon-button" type="button" aria-label="Save Markdown" title="Save Markdown (⌘/Ctrl+S)">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12l4 4v12a2 2 0 0 1-2 2Z"/><path d="M7 3v6h10V3M7 21v-8h10v8"/></svg>
          </button>
          <button class="download icon-button" type="button" aria-label="Download Markdown" title="Download to Downloads">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m-4-4 4 4 4-4M5 16v3h14v-3"/></svg>
          </button>
        </div>
      </header>
      <div class="document-scroll-area">
        <main><div class="document">
          <div class="document-actions">
            <button class="copy icon-button" type="button" aria-label="Copy" title="Copy">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 16H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v3"/><rect x="8" y="8" width="12" height="12" rx="1"/></svg>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="m5 12 4 4L19 6"/></svg>
            </button>
          </div>
          <article aria-label="Markdown document" tabindex="-1"></article><div class="editor" hidden></div>
        </div></main>
      </div>
      <footer>
        <div class="footer-left">
          <div class="folder-picker" hidden>
            <button class="folder-toggle icon-button" type="button" aria-label="Files in this folder" title="Files in this folder" aria-expanded="false" aria-controls="folder-files">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 19V5h6l2 2h10v12Z"/></svg>
            </button>
            <div id="folder-files" class="folder-files" role="group" aria-label="Markdown files in this folder" hidden></div>
          </div>
          <div class="save-info"><span role="status" aria-live="polite"></span><span class="save-location"></span></div>
        </div>
        <div class="document-info">
          <span class="hint">t edit · Esc read</span>
          <span class="word-count"></span>
        </div>
      </footer>
    </div>
    <dialog class="markdown-help" aria-labelledby="markdown-help-title">
      <div class="help-heading">
        <strong id="markdown-help-title">Markdown</strong>
        <form method="dialog"><button class="icon-button" aria-label="Close Markdown help">×</button></form>
      </div>
      <pre># Heading
**Bold**  *Italic*  ~~Strike~~
- List
1. Numbered list
- [ ] Task
&gt; Quote
[Link](url)
![Alt text](image.svg)
\`Inline code\`

| A | B |
| --- | --- |
| 1 | 2 |

\`\`\`mermaid
pie title Time Allocation
  "Coding": 50
  "Meetings": 20
  "Testing": 30
\`\`\`</pre>
    </dialog>`;
  const help = root.querySelector('.markdown-help');
  function toggleHelp() {
    if (help.open) help.close();
    else help.showModal();
  }
  root.querySelector('.help').addEventListener('click', toggleHelp);
  const preview = root.querySelector('article'), editorMount = root.querySelector('.editor');
  const zoomOut = root.querySelector('.zoom-out'), zoomReset = root.querySelector('.zoom-reset'), zoomIn = root.querySelector('.zoom-in');
  const fontSizeDown = root.querySelector('.font-size-down');
  const fontSizeReset = root.querySelector('.font-size-reset');
  const fontSizeUp = root.querySelector('.font-size-up');
  const defaultFontSize = 11;
  const minFontSize = 7.5, maxFontSize = 18;
  let fontSize = defaultFontSize;
  const themeToggle = root.querySelector('.theme-toggle');
  const widthToggle = root.querySelector('.width-toggle');
  const systemTheme = matchMedia('(prefers-color-scheme: dark)');
  const themeStorage = globalThis.chrome?.storage;
  let zoom = 100, themeOverride, themeChanged = false;
  const modeButton = root.querySelector('.mode'), status = root.querySelector('[role="status"]');
  const saveLocation = root.querySelector('.save-location');
  const wordCount = root.querySelector('.word-count');
  const wordSegmenter = new Intl.Segmenter(undefined, { granularity:'word' });
  const wordBoundary = /^(?:BLOCKQUOTE|BR|DD|DIV|DT|H[1-6]|LI|P|PRE|TD|TH|TR)$/;
  const saveButton = root.querySelector('.save'), draftLabel = root.querySelector('.draft-label');
  const downloadButton = root.querySelector('.download');
  const sync = root.querySelector('.draft-sync');
  const syncedIcon = sync.querySelector('.synced'), syncingIcon = sync.querySelector('.syncing');
  const syncError = sync.querySelector('.sync-error');
  const titleInput = root.querySelector('.filename');
  const folderPicker = root.querySelector('.folder-picker');
  const folderToggle = root.querySelector('.folder-toggle');
  const folderFiles = root.querySelector('.folder-files');
  let renderedMarkdown, renderedImageBaseUrl, renderTimer;
  let totalWords = 0, selectedWords;
  titleInput.value = displayTitle(filename);

  const embeddedImages = new Map();
  const embedPrefix = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const readTasks = new Map();
  let bindTasksFrom;
  function imagePlaceholder(target, alt) {
    const id = `${embedPrefix}-${embeddedImages.size}`;
    embeddedImages.set(id, { target, alt });
    return `<span data-md-embed="${id}"></span>`;
  }
  let showEditorNotes = false;
  const markdownParser = new marked.Marked({
    gfm:true, breaks:true,
    extensions:[{
      name:'pageBreak',
      level:'block',
      start(text) {
        const nextLine = text.indexOf('\n') + 1;
        if (!nextLine) return;
        const index = text.slice(nextLine).search(MarkdownEditor.pageBreakLine);
        if (index !== -1) return nextLine + index;
      },
      tokenizer(text) {
        const match = MarkdownEditor.pageBreakStart.exec(text);
        if (match) return { type:'pageBreak', raw:match[0] };
      },
      renderer() { return '<hr class="page-break">'; }
    }, {
      name:'inlineImage',
      level:'inline',
      start(text) { return text.indexOf('![['); },
      tokenizer(text) {
        const match = MarkdownEditor.matchInlineImage(text);
        if (match) return { type:'inlineImage', ...match };
      },
      renderer(token) {
        return imagePlaceholder(token.target);
      }
    }]
  }, MarkdownEditor.extendedMarkdown(embedPrefix, () => showEditorNotes), {
    hooks:{
      processAllTokens(tokens) {
        prepareTasks(tokens, bindTasksFrom);
        return tokens;
      }
    },
    renderer:{
      image({ href, tokens }) {
        return imagePlaceholder(href, this.parser.parseInline(tokens, this.parser.textRenderer));
      },
      listitem(item) {
        if (!item.task) return false;
        const { taskId, checked, loose, tokens } = item;
        const binding = taskId ? `data-md-task="${taskId}"` : 'disabled';
        const input = `<input type="checkbox" class="md-read-task" aria-label="Toggle task" ${binding}${checked ? ' checked' : ''}>`;
        const body = this.parser.parse(tokens, !!loose);
        const content = loose && body.startsWith('<p>') ? `<p>${input} ${body.slice(3)}` : `${input} ${body}`;
        return `<li class="task-list-item">${content}</li>\n`;
      }
    }
  });

  function prepareTasks(tokens, source) {
    const items = new Map();
    markdownParser.walkTokens(tokens, item => {
      if (item.type !== 'list_item') return;
      const first = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(\[[ xX]\](?=[ \t\n]|$)[^\n]*)/.exec(item.raw);
      if (!first) return;
      const marker = first[1].trimEnd();
      if (!item.task) {
        // Marked requires a literal space after the marker, even for an empty task.
        const prefix = /^\[[ xX]\](?:[ \t]+|\n|$)/.exec(item.text);
        const inline = item.tokens[0]?.tokens;
        if (!prefix || !inline) return;
        let remaining = prefix[0].length;
        while (inline.length && remaining >= inline[0].raw.length) remaining -= inline.shift().raw.length;
        if (remaining && inline[0]?.type === 'text') {
          inline[0].raw = inline[0].raw.slice(remaining);
          inline[0].text = inline[0].text.slice(remaining);
        }
        item.task = true;
        item.checked = /x/i.test(marker[1]);
      }
      if (!items.has(marker)) items.set(marker, []);
      items.get(marker).push(item);
    });
    if (source === undefined || !items.size) return;
    const positions = new Map();
    for (const position of MarkdownEditor.taskSourcePositions(source)) {
      if (!positions.has(position.marker)) positions.set(position.marker, []);
      positions.get(position.marker).push(position);
    }
    for (const [marker, tasks] of items) {
      const matches = positions.get(marker);
      // Leave ambiguous tasks disabled if the two parsers disagree about this source.
      if (matches?.length !== tasks.length) continue;
      tasks.forEach((item, index) => {
        const id = `${embedPrefix}-task-${matches[index].from}`;
        item.taskId = id;
        readTasks.set(id, matches[index]);
      });
    }
  }
  function setFontSize(size) {
    fontSize = Math.max(minFontSize, Math.min(maxFontSize, size));
    const printScale = fontSize / defaultFontSize;
    host.style.setProperty('--document-font-size', `${17 * printScale}px`);
    host.style.setProperty('--print-font-scale', printScale);
    fontSizeReset.textContent = `${fontSize}pt`;
    const label = `Print font size ${fontSize} points. Reset to ${defaultFontSize} points`;
    fontSizeReset.title = label;
    fontSizeReset.setAttribute('aria-label', label);
    fontSizeDown.disabled = fontSize === minFontSize;
    fontSizeUp.disabled = fontSize === maxFontSize;
    if (editing) richEditor?.requestMeasure();
  }
  function setZoom(percent) {
    zoom = Math.max(50, Math.min(200, percent));
    host.style.setProperty('--document-zoom', zoom / 100);
    zoomReset.textContent = `${zoom}%`;
    zoomReset.setAttribute('aria-label', `Zoom ${zoom}%. Reset to 100%`);
    zoomOut.disabled = zoom === 50;
    zoomIn.disabled = zoom === 200;
    if (editing) richEditor?.requestMeasure();
  }
  function applyTheme() {
    const dark = themeOverride === 'dark' || (themeOverride === undefined && systemTheme.matches);
    host.dataset.theme = dark ? 'dark' : 'light';
    const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
    themeToggle.title = label;
    themeToggle.setAttribute('aria-label', label);
    themeToggle.querySelector('.moon').toggleAttribute('hidden', dark);
    themeToggle.querySelector('.sun').toggleAttribute('hidden', !dark);
  }
  function restoreTheme(value) {
    themeOverride = value === 'dark' || value === 'light' ? value : undefined;
    applyTheme();
  }
  setZoom(100);
  applyTheme();
  systemTheme.addEventListener('change', applyTheme);
  function setWideLayout(wide) {
    widthToggle.setAttribute('aria-pressed', String(wide));
    widthToggle.title = wide ? 'Switch to standard width' : 'Switch to wide layout';
    host.toggleAttribute('data-wide', wide);
    setPrintOrientation(wide);
    if (editing) richEditor?.requestMeasure();
  }
  widthToggle.addEventListener('click', () => setWideLayout(!host.hasAttribute('data-wide')));
  fontSizeDown.addEventListener('click', () => setFontSize(fontSize - 0.5));
  fontSizeReset.addEventListener('click', () => setFontSize(defaultFontSize));
  fontSizeUp.addEventListener('click', () => setFontSize(fontSize + 0.5));
  zoomOut.addEventListener('click', () => setZoom(zoom - 10));
  zoomReset.addEventListener('click', () => setZoom(100));
  zoomIn.addEventListener('click', () => setZoom(zoom + 10));
  themeToggle.addEventListener('click', () => {
    themeChanged = true;
    restoreTheme(host.dataset.theme === 'dark' ? 'light' : 'dark');
    themeStorage?.local.set({ viewerTheme:themeOverride }).catch(error => console.warn('Could not save the theme preference.', error));
  });
  if (themeStorage) {
    themeStorage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.viewerTheme) return;
      themeChanged = true;
      restoreTheme(changes.viewerTheme.newValue);
    });
    themeStorage.local.get('viewerTheme').then(({ viewerTheme }) => {
      if (!themeChanged) restoreTheme(viewerTheme);
    }).catch(error => console.warn('Could not load the theme preference.', error));
  }
  function getImageBaseUrl() {
    return sourceUrl ?? (savedPath ? MarkdownEditor.localFileUrl(savedPath) : location.href);
  }

  function sanitize(html) {
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT:true, USE_PROFILES:{ html:true },
      FORBID_TAGS:['style','form','iframe','video','audio','source'],
      FORBID_ATTR:['style','srcset','background','poster']
    });
    fragment.querySelectorAll('img').forEach(img => {
      const src = img.getAttribute('src') || '';
      if (!/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src)) {
        const label = document.createElement('span'); label.textContent = `[Image: ${img.alt || src}]`; img.replaceWith(label);
      }
    });
    fragment.querySelectorAll('a').forEach(link => {
      if (link.getAttribute('href')?.startsWith('#')) return;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    });
    return fragment;
  }
  function displayTitle(name) {
    return name.replace(/\.md$/i, '') || 'Untitled';
  }
  function pendingFilename() {
    if (titleInput.value === displayTitle(filename)) return filename;
    const name = titleInput.value.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
    if (!name || /^\.md$/i.test(name)) return filename;
    return /\.md$/i.test(name) ? name : `${name}.md`;
  }
  function hasUnsavedChanges() {
    return markdown !== savedText || pendingFilename() !== savedFilename;
  }
  function currentLocalFile() {
    if (!isExtensionDocument && !isMarkdownFile) return;
    if (!isExtensionDocument && location.protocol !== 'file:') return;
    const target = sourceUrl?.startsWith('file:') ? sourceUrl : savedPath && MarkdownEditor.localFileUrl(savedPath);
    if (!target) return;
    const url = new URL(target);
    url.hash = url.search = '';
    if (/\.md$/i.test(url.pathname)) return url;
  }
  function updateStatus() {
    const dirty = hasUnsavedChanges();
    const isDraft = storedDraft || dirty || (isExtensionDocument && !savedPath && !savedAsName);
    const syncing = typingTimer !== undefined || Boolean(draftWrite);
    const draftError = dirty && !syncing;
    const syncLabel = syncing ? 'Draft autosave pending' : draftError ? 'Draft has unsaved changes' : storedDraft ? 'Draft saved locally' : 'No unsaved changes';
    document.title = displayTitle(pendingFilename());
    const localFile = currentLocalFile();
    folderPicker.hidden = !storageAvailable || !localFile;
    draftLabel.hidden = !isDraft && !viewingOriginal;
    draftLabel.disabled = !localFile || !storageAvailable;
    draftLabel.textContent = isDraft ? 'Draft' : 'Original';
    draftLabel.title = localFile ? (isDraft ? 'View the original file' : 'View the draft') : '';
    sync.setAttribute('aria-label', syncLabel);
    sync.title = syncLabel;
    syncedIcon.toggleAttribute('hidden', syncing || draftError);
    syncingIcon.toggleAttribute('hidden', !syncing);
    syncError.toggleAttribute('hidden', !draftError);
    if (saveNotice) status.textContent = saveNotice;
    else if (dirty) status.textContent = 'Unsaved edits';
    else if (storedDraft) status.textContent = 'Draft saved';
    else status.textContent = savedPath || savedAsName ? 'Saved' : 'Save to choose a location';
    saveLocation.textContent = savedPath ?? savedAsName ?? 'No local file saved';
    saveLocation.title = savedPath ?? (savedAsName ? 'Chrome provides only the filename for Save As' : '');
  }
  function commitTitle() {
    filename = pendingFilename();
    titleInput.value = displayTitle(filename);
    updateStatus();
  }
  function countWords(content) {
    const text = [];
    function collect(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        text.push(node.data);
        return;
      }
      const separatesWords = wordBoundary.test(node.nodeName);
      if (separatesWords) text.push(' ');
      for (const child of node.childNodes) collect(child);
      if (separatesWords) text.push(' ');
    }
    collect(content);
    let count = 0;
    for (const segment of wordSegmenter.segment(text.join(''))) {
      if (segment.isWordLike) count++;
    }
    return count;
  }
  function formatWordCount(count) {
    return `${count.toLocaleString()} ${count === 1 ? 'word' : 'words'}`;
  }
  function updateWordCount() {
    const prefix = selectedWords === undefined ? '' : `(${formatWordCount(selectedWords)}) `;
    wordCount.textContent = prefix + formatWordCount(totalWords);
  }
  function setSelectedWords(count) {
    if (count === selectedWords) return;
    selectedWords = count;
    updateWordCount();
  }
  function countSelectedMarkdown(selection) {
    if (!selection.length) {
      setSelectedWords(undefined);
      return;
    }
    let count = 0;
    for (const source of selection) {
      count += countWords(sanitize(markdownParser.parse(source)));
      embeddedImages.clear();
    }
    setSelectedWords(count);
  }
  function countReadingSelection() {
    if (editing) return;
    const selection = root.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    if (!range || range.collapsed || !range.intersectsNode(preview)) {
      setSelectedWords(undefined);
      return;
    }
    const selected = range.cloneRange();
    if (!preview.contains(selected.startContainer)) selected.setStart(preview, 0);
    if (!preview.contains(selected.endContainer)) selected.setEnd(preview, preview.childNodes.length);
    setSelectedWords(countWords(selected.cloneContents()));
  }
  function renderMarkdown(source, baseUrl, inline = false, bindTasks = false) {
    embeddedImages.clear();
    let html;
    bindTasksFrom = bindTasks ? source : undefined;
    showEditorNotes = inline;
    try {
      html = inline ? markdownParser.parseInline(source) : markdownParser.parse(source);
    } finally {
      bindTasksFrom = undefined;
      showEditorNotes = false;
    }
    const fragment = sanitize(html);
    for (const link of fragment.querySelectorAll('a[data-md-wiki]')) {
      link.dataset.mdLink = `[[${link.dataset.mdWiki}]]`;
      link.removeAttribute('target');
    }
    for (const placeholder of fragment.querySelectorAll('[data-md-embed]')) {
      const image = embeddedImages.get(placeholder.dataset.mdEmbed);
      if (image) placeholder.replaceWith(MarkdownEditor.createInlineImage(image.target, baseUrl, image.alt));
    }
    embeddedImages.clear();
    for (const code of fragment.querySelectorAll('pre > code.language-mermaid')) {
      MarkdownEditor.showMermaid(code.parentElement, code.textContent);
      code.parentElement.classList.add('md-mermaid');
    }
    for (const code of fragment.querySelectorAll('pre > code[class~="language-svg" i]')) {
      const block = code.parentElement;
      const image = MarkdownEditor.showSvg(block, code.textContent);
      if (image) block.replaceWith(image);
    }
    return fragment;
  }
  function render() {
    clearTimeout(renderTimer);
    const baseUrl = getImageBaseUrl();
    if (renderedMarkdown === markdown && renderedImageBaseUrl === baseUrl) return;
    readTasks.clear();
    preview.replaceChildren(renderMarkdown(markdown, baseUrl, false, true));
    totalWords = countWords(preview);
    updateWordCount();
    renderedMarkdown = markdown;
    renderedImageBaseUrl = baseUrl;
  }
  async function printDocument() {
    commitTitle();
    render();
    const images = [...preview.querySelectorAll('.md-svg-image')];
    if (images.length) await Promise.allSettled(images.map(image => image.decode()));
    window.print();
  }
  const copyButton = root.querySelector('.copy');
  const [copyIcon, copiedIcon] = copyButton.querySelectorAll('svg');
  let copyFeedbackTimer;
  copyButton.addEventListener('click', async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(markdown);
      } else {
        // Clipboard API access requires a secure context.
        const field = document.createElement('textarea');
        field.value = markdown;
        field.readOnly = true;
        field.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
        root.append(field);
        try {
          field.select();
          if (!document.execCommand('copy')) throw new Error('Copy failed');
        } finally {
          field.remove();
          copyButton.focus({ preventScroll:true });
        }
      }
      copyIcon.setAttribute('hidden', '');
      copiedIcon.removeAttribute('hidden');
      copyButton.title = 'Copied';
    } catch {
      copyIcon.removeAttribute('hidden');
      copiedIcon.setAttribute('hidden', '');
      copyButton.title = 'Copy failed';
    }
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => {
      copyIcon.removeAttribute('hidden');
      copiedIcon.setAttribute('hidden', '');
      copyButton.title = 'Copy';
    }, 1800);
  });
  let printLayout;
  function documentAnchor(href) {
    if (!href.startsWith('#')) return null;
    let id;
    try { id = decodeURIComponent(href.slice(1)); } catch { return null; }
    const anchor = root.getElementById(id);
    return preview.contains(anchor) ? anchor : null;
  }
  function openLink(source) {
    const wiki = /^\[\[([^\]\n]+)\]\]$/.exec(source);
    if (wiki) { openWikiLink(wiki[1].split('|')[0].trim()); return; }
    const fragment = sanitize(marked.parseInline(source, { gfm:true }));
    const href = fragment.querySelector('a[href]')?.getAttribute('href');
    if (!href) return;
    if (href.startsWith('#')) {
      render();
      const anchor = documentAnchor(href);
      if (anchor) {
        setEditing(false);
        anchor.scrollIntoView();
      }
      return;
    }
    let url;
    try { url = new URL(href, document.baseURI); } catch { return; }
    if (['http:', 'https:', 'file:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer');
  }
  async function openWikiLink(target) {
    const file = currentLocalFile();
    if (!file) return;
    try {
      const url = await requestStorage('resolve-wiki-link', { url:file.href, target });
      await switchFile(new URL(url));
      const heading = target.indexOf('#');
      if (heading >= 0) documentAnchor(`#${encodeURIComponent(target.slice(heading + 1))}`)?.scrollIntoView();
    } catch {
      saveNotice = 'Could not find the linked Markdown file.';
      updateStatus();
    }
  }
  function setEditing(value) {
    if (editing === value) return;
    editing = value; editorMount.hidden = !editing; preview.hidden = editing;
    modeButton.textContent = editing ? 'Read' : 'Edit';
    modeButton.title = editing ? 'Read (Escape)' : 'Edit (t)';
    if (editing) {
      if (!richEditor) {
        richEditor = MarkdownEditor.createEditor(editorMount, markdown, value => {
          markdown = value;
          // Keep a rendered copy ready for Chrome's own Print menu.
          clearTimeout(renderTimer);
          renderTimer = setTimeout(render, 150);
          documentChanged();
        }, openLink, getImageBaseUrl, countSelectedMarkdown, (cell, baseUrl) => renderMarkdown(cell, baseUrl, true));
      }
      richEditor.focus();
      richEditor.requestMeasure();
      countSelectedMarkdown(richEditor.selectedMarkdown());
    } else {
      richEditor?.blur();
      setSelectedWords(undefined);
      render();
    }
  }
  function documentChanged() {
    autosaveBlocked = false;
    saveNotice = '';
    if (storageAvailable) {
      const now = performance.now();
      if (lastEditAt !== undefined) {
        const gap = now - lastEditAt;
        typingInterval = typingInterval === undefined ? gap : typingInterval * 0.75 + gap * 0.25;
      }
      lastEditAt = now;
      const idleDelay = typingInterval === undefined ? 750 : Math.max(350, Math.min(1200, typingInterval * 2.5));
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        typingTimer = lastEditAt = typingInterval = undefined;
        saveDraft();
        updateStatus();
      }, idleDelay);
    }
    updateStatus();
  }
  function updateDraftUrl() {
    if (!isExtensionDocument) return;
    const url = new URL(location.href);
    if (storedDraft) url.searchParams.set('draft', storedDraft.id);
    else url.searchParams.delete('draft');
    history.replaceState(history.state, '', url);
  }
  async function persistDraft(snapshot) {
    try {
      storedDraft = await requestStorage('save-draft', {
        ...snapshot,
        savedPath,
        savedAsName,
        sourceUrl,
        id: storedDraft?.id,
        revision: storedDraft?.revision
      });
      if (!downloadCleanup) {
        if (storedDraft) {
          savedFilename = snapshot.filename;
          savedText = snapshot.markdown;
        } else {
          autosaveBlocked = snapshot.markdown === markdown && snapshot.filename === pendingFilename();
          if (autosaveBlocked) saveNotice = 'Draft deleted';
        }
        updateDraftUrl();
      }
    } catch {
      if (!downloadCleanup) saveNotice = 'Could not autosave the draft. Retrying automatically.';
    }
  }
  function saveDraft() {
    if (!storageAvailable || draftWrite || downloadCleanup || autosaveBlocked || !hasUnsavedChanges()) return;
    const snapshot = { filename: pendingFilename(), markdown };
    saveNotice = '';
    draftWrite = persistDraft(snapshot).finally(() => {
      draftWrite = undefined;
      updateStatus();
      if (typingTimer === undefined && (snapshot.markdown !== markdown || snapshot.filename !== pendingFilename())) {
        saveDraft();
      }
    });
    updateStatus();
  }
  async function flushDraft() {
    while (draftWrite) await draftWrite;
    if (hasUnsavedChanges()) {
      saveDraft();
      await draftWrite;
    }
    return !hasUnsavedChanges();
  }
  const folderMenus = [];
  let browsingFolder;
  let folderHoverTimer;
  function closeSubfolders(depth) {
    clearTimeout(folderHoverTimer);
    while (folderMenus.length > depth) {
      const menu = folderMenus.pop();
      menu.parentButton?.setAttribute('aria-expanded', 'false');
      if (menu.element !== folderFiles) menu.element.remove();
    }
  }
  function closeFolder() {
    closeSubfolders(0);
    browsingFolder = undefined;
    folderFiles.hidden = true;
    folderToggle.setAttribute('aria-expanded', 'false');
  }
  function showFolderMessage(message, menu = folderFiles) {
    const notice = document.createElement('div');
    notice.className = 'folder-message';
    notice.setAttribute('aria-live', 'polite');
    notice.textContent = message;
    (menu.querySelector('.folder-items') ?? menu).replaceChildren(notice);
    return notice;
  }
  async function switchFile(file, original = false) {
    if (switchingFile || saveButton.disabled) return;
    switchingFile = true;
    try {
      if (!await flushDraft()) throw new Error('Could not save the current draft.');
      const result = await requestStorage('open-folder-file', { url:file.href, original });
      // A user can continue editing while the next file is loading.
      if (!await flushDraft()) throw new Error('Could not save the current draft.');
      const destination = new URL(file);
      destination.hash = destination.search = '';
      const current = new URL(location.href);
      current.hash = current.search = '';
      if (destination.href !== current.href) {
        location.assign(file.href);
        return;
      }
      clearTimeout(typingTimer);
      clearTimeout(renderTimer);
      typingTimer = lastEditAt = typingInterval = undefined;
      setEditing(false);
      richEditor?.destroy();
      richEditor = null;
      storedDraft = result.draft;
      sourceUrl = file.href;
      browsingFolder = undefined;
      savedPath = storedDraft?.savedPath ?? localMarkdownPath(file);
      savedAsName = storedDraft?.savedAsName;
      lastSaveHandle = undefined;
      filename = savedFilename = storedDraft?.filename ?? decodeURIComponent(file.pathname.split('/').pop());
      titleInput.value = displayTitle(filename);
      markdown = savedText = storedDraft?.markdown ?? result.markdown;
      autosaveBlocked = false;
      viewingOriginal = original;
      saveNotice = '';
      history.replaceState({ ...history.state, markdownOriginal:original }, '');
      closeFolder();
      render();
      root.querySelector('main').scrollTop = 0;
      updateDraftUrl();
      updateStatus();
      (original ? draftLabel : folderToggle).focus({ preventScroll:true });
    } catch (error) {
      saveNotice = error.message === 'Could not save the current draft.'
        ? error.message : 'Could not open the Markdown file.';
      updateStatus();
    } finally {
      switchingFile = false;
    }
  }
  function positionSubfolder(menu) {
    if (!menu.parentButton) return;
    const row = menu.parentButton.getBoundingClientRect();
    const parent = menu.parentButton.closest('.folder-files').getBoundingClientRect();
    const bounds = menu.element.getBoundingClientRect();
    let left = parent.right - 3;
    if (left + bounds.width > innerWidth - 8) left = parent.left - bounds.width + 3;
    menu.element.style.left = `${Math.max(8, Math.min(left, innerWidth - bounds.width - 8))}px`;
    menu.element.style.top = `${Math.max(8, Math.min(row.top, innerHeight - bounds.height - 8))}px`;
  }
  async function openSubfolder(parent, button, folder, focus = false) {
    clearTimeout(folderHoverTimer);
    const depth = folderMenus.indexOf(parent) + 1;
    if (!depth) return;
    if (folderMenus[depth]?.parentButton === button) {
      if (focus) folderMenus[depth].element.querySelector('button')?.focus();
      return;
    }
    closeSubfolders(depth);
    const element = document.createElement('div');
    element.className = 'folder-files folder-submenu';
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', `Files in ${button.title}`);
    const menu = { element, folder, parentButton:button };
    folderMenus.push(menu);
    button.setAttribute('aria-expanded', 'true');
    folderPicker.append(element);
    element.addEventListener('pointerenter', () => clearTimeout(folderHoverTimer));
    element.addEventListener('scroll', () => {
      const depth = folderMenus.indexOf(menu);
      if (depth >= 0) closeSubfolders(depth + 1);
    }, true);
    await renderFolder(menu);
    if (focus && folderMenus.includes(menu)) element.querySelector('button')?.focus();
  }
  function addFolderRefresh(menu) {
    if (menu.parentButton) return;
    const controls = document.createElement('div');
    controls.className = 'folder-controls';
    const parent = document.createElement('button');
    parent.type = 'button';
    parent.className = 'folder-parent icon-button';
    parent.setAttribute('aria-label', 'Parent folder');
    parent.title = 'Parent folder';
    parent.disabled = new URL('..', menu.folder).href === menu.folder.href;
    parent.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 10 6-6 6 6M12 4v16"/></svg>';
    parent.addEventListener('click', () => {
      browsingFolder = menu.folder = new URL('..', menu.folder);
      renderFolder(menu);
    });
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'folder-refresh icon-button';
    refresh.setAttribute('aria-label', 'Refresh folder');
    refresh.title = 'Refresh folder';
    refresh.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7"/></svg>';
    refresh.addEventListener('click', () => renderFolder(menu, true));
    controls.addEventListener('pointerenter', () => closeSubfolders(1));
    controls.append(parent, refresh);
    menu.element.append(controls);
  }
  async function renderFolder(menu, refresh = false) {
    closeSubfolders(folderMenus.indexOf(menu) + 1);
    menu.element.replaceChildren();
    if (!menu.parentButton) {
      const title = document.createElement('div');
      title.className = 'folder-title';
      title.setAttribute('role', 'heading');
      title.setAttribute('aria-level', '2');
      const name = menu.folder.pathname.split('/').filter(Boolean).at(-1);
      title.textContent = name ? decodeURIComponent(name) : menu.folder.hostname || '/';
      title.title = localMarkdownPath(menu.folder);
      menu.element.append(title);
    }
    const items = document.createElement('div');
    items.className = 'folder-items';
    menu.element.append(items);
    addFolderRefresh(menu);
    const controls = menu.element.querySelector('.folder-controls');
    controls?.querySelectorAll('button').forEach(button => { button.disabled = true; });
    const loading = showFolderMessage('Loading files…', menu.element);
    positionSubfolder(menu);
    try {
      const entries = await requestStorage('list-folder', { url:menu.folder.href, refresh });
      if (!folderMenus.includes(menu) || !loading.isConnected) return;
      const buttons = document.createDocumentFragment();
      for (const { name, directory } of entries) {
        const target = new URL(encodeURIComponent(name) + (directory ? '/' : ''), menu.folder);
        const button = document.createElement('button');
        button.type = 'button';
        button.title = name;
        if (directory) {
          button.className = 'folder-directory';
          button.setAttribute('aria-label', name);
          button.setAttribute('aria-expanded', 'false');
          button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 19V5h6l2 2h10v12Z"/></svg><span></span><svg class="folder-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 2 4 4-4 4"/></svg>';
          button.querySelector('span').textContent = name;
          button.addEventListener('click', () => {
            browsingFolder = target;
            loadFolder();
          });
          button.addEventListener('pointerenter', () => {
            clearTimeout(folderHoverTimer);
            folderHoverTimer = setTimeout(() => openSubfolder(menu, button, target), 180);
          });
          button.addEventListener('pointerleave', () => clearTimeout(folderHoverTimer));
          button.addEventListener('keydown', event => {
            if (event.key !== 'ArrowRight') return;
            event.preventDefault();
            openSubfolder(menu, button, target, true);
          });
        } else {
          button.textContent = button.title = displayTitle(name);
          if (target.href === currentLocalFile()?.href) button.setAttribute('aria-current', 'true');
          button.addEventListener('click', () => switchFile(target));
          button.addEventListener('pointerenter', () => closeSubfolders(folderMenus.indexOf(menu) + 1));
        }
        buttons.append(button);
      }
      items.replaceChildren(buttons);
      if (!entries.length) showFolderMessage('No Markdown files or subfolders.', menu.element);
    } catch {
      if (!folderMenus.includes(menu) || !loading.isConnected) return;
      showFolderMessage('Could not read this folder.', menu.element);
    }
    if (controls) {
      controls.querySelector('.folder-parent').disabled = new URL('..', menu.folder).href === menu.folder.href;
      controls.querySelector('.folder-refresh').disabled = false;
    }
    positionSubfolder(menu);
  }
  function loadFolder() {
    const file = currentLocalFile();
    if (!file) return;
    closeSubfolders(0);
    folderFiles.hidden = false;
    folderToggle.setAttribute('aria-expanded', 'true');
    const menu = { element:folderFiles, folder:browsingFolder ?? new URL('.', file) };
    folderMenus.push(menu);
    renderFolder(menu);
  }
  folderToggle.addEventListener('click', () => {
    if (!folderFiles.hidden) { closeFolder(); return; }
    loadFolder();
  });
  folderPicker.addEventListener('keydown', event => {
    const button = event.composedPath().find(node => node instanceof HTMLButtonElement);
    const index = folderMenus.findIndex(menu => menu.element === button?.closest('.folder-files'));
    if (index < 0) return;
    if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault();
      const parent = folderMenus[index].parentButton;
      closeSubfolders(index);
      parent.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const buttons = Array.from(folderMenus[index].element.querySelectorAll('button'));
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      buttons[(buttons.indexOf(button) + offset + buttons.length) % buttons.length]?.focus();
    }
  });
  folderFiles.addEventListener('scroll', () => closeSubfolders(1), true);
  window.addEventListener('resize', closeFolder);
  draftLabel.addEventListener('click', () => {
    const file = currentLocalFile();
    if (file) switchFile(file, draftLabel.textContent === 'Draft');
  });
  window.addEventListener('pointerdown', event => {
    if (!event.composedPath().includes(folderPicker)) closeFolder();
  });
  async function downloadMarkdown(snapshot) {
    const id = await requestStorage('start-save', snapshot);
    let result = await requestStorage('save-status', { id });
    while (result.state === 'in_progress') {
      await new Promise(resolve => setTimeout(resolve, 500));
      result = await requestStorage('save-status', { id });
    }
    return result;
  }
  async function saveFromInsecurePage(snapshot) {
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    let result;
    const relay = (message, sender, respond) => {
      if (sender.id !== chrome.runtime.id || message?.token !== token) return;
      if (message.type === 'save-picker-file') respond(snapshot);
      if (message.type === 'save-picker-result') {
        result = message.result;
        respond(true);
      }
    };
    chrome.runtime.onMessage.addListener(relay);
    try {
      const tabId = await requestStorage('open-save-picker', { token });
      while (!result) {
        const open = await requestStorage('save-picker-open', { tabId });
        if (!open) return result ?? { state:'cancelled' };
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return result;
    } finally {
      chrome.runtime.onMessage.removeListener(relay);
    }
  }
  async function saveWithPicker(snapshot) {
    if (!window.showSaveFilePicker) return saveFromInsecurePage(snapshot);
    lastSaveHandle = await writeWithSavePicker(snapshot.filename, snapshot.markdown, lastSaveHandle);
    return { state:'complete', filename:lastSaveHandle.name };
  }
  async function save(saveAs = true) {
    if (saveButton.disabled || switchingFile) return;
    commitTitle();
    const snapshot = { filename, markdown };
    saveButton.disabled = downloadButton.disabled = true;
    saveNotice = saveAs ? 'Choose a save location…' : 'Downloading…';
    updateStatus();
    try {
      const result = await (saveAs ? saveWithPicker(snapshot) : downloadMarkdown(snapshot));
      if (result.state === 'cancelled') {
        saveNotice = 'Save canceled';
        return;
      }
      if (result.state !== 'complete' || !(saveAs ? result.filename : result.path)) throw new Error('Save did not complete.');

      downloadCleanup = true;
      if (draftWrite) await draftWrite;
      const previousImageBaseUrl = getImageBaseUrl();
      savedPath = result.path;
      savedAsName = saveAs ? result.filename : undefined;
      if (getImageBaseUrl() !== previousImageBaseUrl) {
        richEditor?.refreshImages();
        render();
      }
      savedFilename = saveAs ? result.filename : snapshot.filename;
      savedText = snapshot.markdown;
      if (pendingFilename() === snapshot.filename) {
        filename = savedFilename;
        titleInput.value = displayTitle(filename);
      }
      saveNotice = '';
      if (storedDraft && !hasUnsavedChanges()) {
        try {
          const removed = await requestStorage('delete-draft', { id: storedDraft.id, revision: storedDraft.revision });
          if (!removed) saveNotice = 'File saved · newer draft kept';
          storedDraft = undefined;
        } catch {
          saveNotice = 'File saved · could not remove the draft';
        }
      }
      updateDraftUrl();
    } catch (error) {
      saveNotice = error.name === 'AbortError' ? 'Save canceled' : 'Could not save the file. Try again.';
    } finally {
      const saved = downloadCleanup;
      downloadCleanup = false;
      saveButton.disabled = downloadButton.disabled = false;
      updateStatus();
      if (saved && typingTimer === undefined) saveDraft();
    }
  }
  titleInput.addEventListener('input', documentChanged);
  titleInput.addEventListener('blur', commitTitle);
  titleInput.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      if (editing) richEditor.focus();
      else setEditing(true);
      return;
    }
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    if (event.key === 'Escape' && titleInput.value !== displayTitle(filename)) {
      titleInput.value = displayTitle(filename);
      documentChanged();
    }
    if (editing) richEditor.focus();
    else preview.focus({ preventScroll:true });
  });
  saveButton.addEventListener('click', () => save());
  downloadButton.addEventListener('click', () => save(false));
  root.querySelector('.print').addEventListener('click', printDocument);
  window.addEventListener('beforeprint', () => {
    // Chromium can reject Trusted Types callbacks while dispatching this event.
    document.documentElement.style.setProperty('overflow', 'visible', 'important');
    printLayout?.remove();
    printLayout = MarkdownEditor.paginateFootnotes(preview, root);
  });
  window.addEventListener('afterprint', () => {
    printLayout?.remove();
    printLayout = null;
    document.documentElement.style.setProperty('overflow', 'hidden', 'important');
    updateStatus();
  });
  modeButton.addEventListener('click', () => setEditing(!editing));
  root.addEventListener('drop', event => {
    // Keep CodeMirror and Chrome from opening or inserting a dropped image file.
    if (![...(event.dataTransfer?.files ?? [])].some(file => file.type.startsWith('image/'))) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  preview.addEventListener('click', event => {
    const wiki = event.target.closest('a[data-md-wiki]');
    if (wiki) {
      event.preventDefault();
      openWikiLink(wiki.dataset.mdWiki);
      return;
    }
    const href = event.target.closest('a[href^="#"]')?.getAttribute('href');
    if (!href) return;
    event.preventDefault();
    const anchor = documentAnchor(href);
    if (!anchor) return;
    if (anchor.matches('.footnote-reference, .footnote-item')) {
      anchor.focus({ preventScroll:true });
      anchor.scrollIntoView({ block:'center' });
    } else {
      anchor.scrollIntoView();
    }
  });
  preview.addEventListener('change', event => {
    const checkbox = event.target;
    const id = checkbox.dataset.mdTask;
    const task = readTasks.get(id);
    if (!task || renderedMarkdown !== markdown) return;
    if (richEditor) {
      richEditor.setTaskChecked(task.from, checkbox.checked);
    } else {
      const from = task.sourceFrom + 1;
      markdown = markdown.slice(0, from) + (checkbox.checked ? 'x' : ' ') + markdown.slice(from + 1);
      documentChanged();
    }
    render();
    preview.querySelector(`[data-md-task="${id}"]`)?.focus({ preventScroll:true });
  });
  document.addEventListener('selectionchange', countReadingSelection);
  window.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key === '/') {
      event.preventDefault();
      toggleHelp();
      return;
    }
    if (help.open) return;
    if (event.key === 'Escape' && !folderFiles.hidden) {
      if (folderMenus.length > 1) {
        const parent = folderMenus.at(-1).parentButton;
        closeSubfolders(folderMenus.length - 1);
        parent.focus();
        event.preventDefault();
        return;
      }
      closeFolder();
      folderToggle.focus();
      event.preventDefault();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); save(); return; }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      printDocument();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.composedPath().includes(titleInput)) return;
    if (event.key === 'Escape' && editing) { event.preventDefault(); setEditing(false); return; }
    // Do not swallow shortcut letters while typing into the document or dialogs.
    const typing = event.composedPath().some(node => node instanceof HTMLElement &&
      (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)));
    if (typing) return;
    if (event.key === 't') { event.preventDefault(); setEditing(true); }
  }, true);
  window.addEventListener('beforeunload', event => {
    if (hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; }
  });
  document.documentElement.style.cssText = 'margin:0!important;padding:0!important;overflow:hidden!important;';
  document.body.replaceChildren(host); document.body.style.cssText = 'margin:0!important;padding:0!important;';
  const printStyle = document.createElement('style');
  function setPrintOrientation(wide) {
    printStyle.textContent = `@page { size:A4 ${wide ? 'landscape' : 'portrait'}; margin:20mm; }
      @media print { html, body { height:auto!important; background:#fff!important; } }`;
  }
  setWideLayout(isTextFile);
  document.head.append(printStyle);
  render();
  if (location.hash) documentAnchor(location.hash)?.scrollIntoView();
  updateStatus();
  if (storageAvailable) setInterval(saveDraft, 30000);
  if (isExtensionDocument && !activeFile) {
    setEditing(true);
    if (!storedDraft) {
      titleInput.focus();
      titleInput.select();
    }
  } else if (storageAvailable) {
    requestStorage('record-open', { filename }).catch(error => console.error(error));
  }
})();
