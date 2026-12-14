importScripts('storage-client.js');

let database;
let creatingDownloadDocument;
let draftOperations = Promise.resolve();
let draftMigration;
const draftPrefix = 'markdownDraft:';
const draftMigrationKey = 'markdownDraftMigrationComplete';

function ensureDownloadDocument() {
  if (!creatingDownloadDocument) {
    creatingDownloadDocument = (async () => {
      const url = chrome.runtime.getURL('download.html');
      const contexts = await clients.matchAll({ includeUncontrolled: true, type: 'window' });
      if (contexts.some(context => context.url === url)) return;
      await chrome.offscreen.createDocument({
        url: 'download.html',
        reasons: ['BLOBS'],
        justification: 'Create Markdown files for the Download button.'
      });
    })().finally(() => { creatingDownloadDocument = undefined; });
  }
  return creatingDownloadDocument;
}

function revokeDownloadUrl(url) {
  return chrome.runtime.sendMessage({ target: 'download-document', type: 'revoke-blob', url });
}

async function startDownload(filename, markdown) {
  await ensureDownloadDocument();
  const url = await chrome.runtime.sendMessage({ target: 'download-document', type: 'create-blob', markdown });
  try {
    return await chrome.downloads.download({ url, filename, saveAs: false });
  } catch (error) {
    await revokeDownloadUrl(url);
    throw error;
  }
}

async function saveStatus(id) {
  const [item] = await chrome.downloads.search({ id });
  if (!item || item.byExtensionId !== chrome.runtime.id || item.error === 'USER_CANCELED') return { state: 'cancelled' };
  return { state: item.state, path: item.state === 'complete' ? item.filename : undefined };
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current !== 'complete' && state?.current !== 'interrupted') return;
  chrome.downloads.search({ id }).then(([item]) => {
    if (item?.byExtensionId === chrome.runtime.id && item.url.startsWith(`blob:${chrome.runtime.getURL('')}`)) {
      return revokeDownloadUrl(item.url);
    }
  }).catch(error => console.error('Could not release the Markdown download.', error));
});

function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('offline-markdown-editor', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('drafts', { keyPath: 'id' });
        request.result.createObjectStore('history');
      };
      request.onerror = () => {
        database = undefined;
        reject(request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => { database = undefined; };
        db.onversionchange = () => {
          db.close();
          database = undefined;
        };
        resolve(db);
      };
    });
  }
  return database;
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact(stores, mode, operation) {
  const db = await openDatabase();
  const transaction = db.transaction(stores, mode);
  const complete = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
  const [result] = await Promise.all([
    Promise.resolve().then(() => operation(transaction)),
    complete
  ]);
  return result;
}

async function migrateDrafts() {
  const storage = chrome.storage.local;
  if ((await storage.get(draftMigrationKey))[draftMigrationKey]) return;
  const drafts = await transact('drafts', 'readonly', transaction => read(transaction.objectStore('drafts').getAll()));
  const entries = Object.fromEntries(drafts.map(draft => [draftPrefix + draft.id, draft]));
  await storage.set({ ...entries, [draftMigrationKey]: true });
}

function withDraftStorage(operation) {
  const result = draftOperations.then(async () => {
    draftMigration ??= migrateDrafts().catch(error => {
      console.warn('Could not migrate older Markdown drafts.', error);
    });
    await draftMigration;
    return operation(chrome.storage.local);
  });
  draftOperations = result.catch(() => {});
  return result;
}

const folderReads = new Map();

function cachedFolder(folder, refresh = false) {
  if (folderReads.has(folder.href)) return folderReads.get(folder.href);
  const operation = (async () => {
    const key = `markdownFolderEntries:${folder.href}`;
    if (!refresh) {
      const cached = (await chrome.storage.session.get(key))[key];
      if (cached) return cached;
    }
    const names = await listFolder(folder);
    await chrome.storage.session.set({ [key]:names });
    return names;
  })().finally(() => folderReads.delete(folder.href));
  folderReads.set(folder.href, operation);
  return operation;
}

async function listFolder(folder) {
  // Chrome only exposes directory listings through navigation, not fetch().
  const tab = await chrome.tabs.create({ url:folder.href, active:false });
  try {
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(updated);
        chrome.tabs.onRemoved.removeListener(removed);
        error ? reject(error) : resolve();
      };
      const updated = (id, change, current) => {
        if (current.url === 'about:blank') return;
        if (id === tab.id && change.status === 'complete') {
          finish(current.url === folder.href ? undefined : new Error('Could not load the folder.'));
        }
      };
      const removed = id => {
        if (id === tab.id) finish(new Error('The folder tab was closed.'));
      };
      const timeout = setTimeout(() => finish(new Error('Reading the folder timed out.')), 10000);
      chrome.tabs.onUpdated.addListener(updated);
      chrome.tabs.onRemoved.addListener(removed);
      // Navigation can finish before tabs.create() resolves.
      chrome.tabs.get(tab.id).then(current => updated(tab.id, { status:current.status }, current), finish);
    });
    const response = await chrome.tabs.sendMessage(tab.id, { type:'read-folder-listing' }, { frameId:0 });
    if (!response?.ok) throw new Error('Could not read the folder.');
    return response.entries.sort((a, b) => Number(b.directory) - Number(a.directory) ||
      a.name.localeCompare(b.name, undefined, { numeric:true }));
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function resolveWikiLink(source, target) {
  const path = target.split('#')[0].trim().replaceAll('\\', '/');
  if (!path || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith('/')) {
    throw new Error('Expected a relative Markdown link.');
  }
  const filename = /\.md$/i.test(path) ? path : `${path}.md`;
  const encoded = filename.split('/').map(encodeURIComponent).join('/');
  const current = new URL('.', source);
  const tried = new Set();
  async function exists(url) {
    if (tried.has(url.href)) return false;
    tried.add(url.href);
    try { return (await fetch(url.href, { cache:'no-store' })).ok; } catch { return false; }
  }
  const local = new URL(encoded, current);
  if (await exists(local)) return local.href;
  // Bare note names may live in a child folder, as in Obsidian vaults.
  if (!path.includes('/')) {
    const queue = [current];
    for (let index = 0; index < queue.length && index < 200; index++) {
      let entries;
      try { entries = await cachedFolder(queue[index]); } catch { continue; }
      const match = entries.find(entry => !entry.directory && entry.name.toLowerCase() === filename.toLowerCase());
      if (match) return new URL(encodeURIComponent(match.name), queue[index]).href;
      for (const entry of entries) {
        if (entry.directory && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          queue.push(new URL(`${encodeURIComponent(entry.name)}/`, queue[index]));
        }
      }
    }
  }
  // Vault-relative paths can start above the currently opened document.
  for (let folder = new URL('..', current); ; folder = new URL('..', folder)) {
    const candidate = new URL(encoded, folder);
    if (await exists(candidate)) return candidate.href;
    if (new URL('..', folder).href === folder.href) break;
  }
  throw new Error('Could not find the linked Markdown file.');
}

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'start-save':
      return startDownload(message.filename, message.markdown);
    case 'save-status':
      return saveStatus(message.id);
    case 'open-save-picker': {
      const url = new URL(chrome.runtime.getURL('save-as.html'));
      url.hash = new URLSearchParams({ tab:sender.tab.id, token:message.token }).toString();
      const tab = await chrome.tabs.create({ url:url.href, windowId:sender.tab.windowId });
      return tab.id;
    }
    case 'save-picker-open': {
      try {
        const tab = await chrome.tabs.get(message.tabId);
        const url = tab.pendingUrl ?? tab.url;
        return !url || url === 'about:blank' || url.split('#')[0] === chrome.runtime.getURL('save-as.html');
      } catch {
        return false;
      }
    }
    case 'save-picker-file':
    case 'save-picker-result': {
      if (sender.url?.split('#')[0] !== chrome.runtime.getURL('save-as.html')) return;
      return chrome.tabs.sendMessage(message.sourceTabId, {
        type:message.type,
        token:message.token,
        result:message.result
      }, { frameId:0 });
    }
    case 'record-open': {
      const url = new URL(sender.url);
      if (!['file:', 'https:', 'http:'].includes(url.protocol) || !/\.md$/i.test(url.pathname)) return;
      url.hash = '';
      return transact('history', 'readwrite', async transaction => {
        const store = transaction.objectStore('history');
        const recent = await read(store.get('recent')) ?? [];
        const entry = { url: url.href, filename: message.filename };
        store.put([entry, ...recent.filter(file => file.url !== entry.url)].slice(0, 5), 'recent');
      });
    }
    case 'list-folder':
    case 'resolve-wiki-link':
    case 'open-folder-file': {
      const file = new URL(message.url);
      const caller = new URL(sender.url);
      const listing = message.type === 'list-folder';
      const folder = new URL('.', file);
      const fromViewer = caller.href.split(/[?#]/)[0] === chrome.runtime.getURL('new.html');
      if (sender.frameId !== 0 || file.protocol !== 'file:' ||
          (!(listing && file.pathname.endsWith('/')) && !/\.md$/i.test(file.pathname)) ||
          (!fromViewer && (caller.protocol !== 'file:' || !/\.md$/i.test(caller.pathname) ||
            file.hostname !== caller.hostname))) {
        throw new Error('Expected a local folder or Markdown file.');
      }
      file.hash = file.search = '';
      if (message.type === 'resolve-wiki-link') return resolveWikiLink(file, message.target);
      if (message.type === 'list-folder') {
        return cachedFolder(folder, message.refresh === true);
      }
      if (!message.original) {
        const path = localMarkdownPath(file);
        const draft = await withDraftStorage(async storage => {
          const records = await storage.get(null);
          return Object.entries(records)
            .filter(([key, draft]) => key.startsWith(draftPrefix) &&
              (draft.sourceUrl?.split(/[?#]/)[0] === file.href || draft.savedPath === path))
            .map(([, draft]) => draft)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        });
        if (draft) return { draft };
      }
      const response = await fetch(file.href, { cache:'no-store' });
      if (!response.ok) throw new Error('Could not read the Markdown file.');
      return { markdown:await response.text() };
    }
    case 'list-files':
      return withDraftStorage(async storage => {
        const entries = await storage.get(null);
        const drafts = Object.entries(entries)
          .filter(([key]) => key.startsWith(draftPrefix))
          .map(([, draft]) => draft)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(({ id, filename }) => ({ id, filename }));
        const recent = await transact('history', 'readonly', transaction => read(transaction.objectStore('history').get('recent')))
          .catch(error => console.warn('Could not load recently opened Markdown files.', error));
        return { drafts, recent: recent ?? [] };
      });
    case 'get-draft':
      return withDraftStorage(async storage => {
        const key = draftPrefix + message.id;
        return (await storage.get(key))[key];
      });
    case 'save-draft':
      return withDraftStorage(async storage => {
        const key = draftPrefix + message.id;
        const current = message.id ? (await storage.get(key))[key] : undefined;
        if (message.id && !current) return null;
        const draft = {
          id: current && current.revision === message.revision ? current.id : crypto.randomUUID(),
          revision: crypto.randomUUID(),
          filename: message.filename,
          markdown: message.markdown,
          savedPath: message.savedPath,
          savedAsName: message.savedAsName,
          sourceUrl: message.sourceUrl,
          updatedAt: Date.now()
        };
        await storage.set({ [draftPrefix + draft.id]: draft });
        return draft;
      });
    case 'delete-draft':
      return withDraftStorage(async storage => {
        const key = draftPrefix + message.id;
        const current = (await storage.get(key))[key];
        if (!current) return true;
        if (message.revision !== undefined && current.revision !== message.revision) return false;
        await storage.remove(key);
        return true;
      });
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message?.type || message.target === 'download-document') return;
  const extensionPage = sender.url?.startsWith(chrome.runtime.getURL(''));
  const requiresExtensionPage = message.type === 'list-files' || message.type === 'get-draft' ||
    (message.type === 'delete-draft' && message.revision === undefined);
  if (requiresExtensionPage && !extensionPage) return;

  handleMessage(message, sender).then(
    result => respond({ ok: true, result }),
    error => {
      console.error('Could not complete the Markdown request.', error);
      respond({ ok: false });
    }
  );
  return true;
});
