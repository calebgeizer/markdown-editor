if (location.protocol === 'file:' && location.pathname.endsWith('/')) {
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== 'read-folder-listing') return;
    const listing = document.querySelector('#tbody');
    if (!listing) {
      respond({ ok:false });
      return;
    }
    const entries = Array.from(listing.querySelectorAll('a.file, a.dir'), link => {
      const url = new URL(link.href);
      const directory = link.classList.contains('dir');
      const path = directory ? url.pathname.replace(/\/$/, '') : url.pathname;
      const name = decodeURIComponent(path.split('/').pop());
      if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) return null;
      const expected = new URL(encodeURIComponent(name) + (directory ? '/' : ''), location.href);
      if (url.href !== expected.href || (!directory && !/\.md$/i.test(name))) return null;
      return { name, directory };
    }).filter(Boolean);
    respond({ ok:true, entries });
  });
}
