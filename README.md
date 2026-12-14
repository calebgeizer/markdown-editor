# markdown-editor

A light weight chrome extension that lets you create, view and edit markdown files in browser. Open a markdown file or click the chrome extension icon to get started!

## Install

The extension comes with its browser bundle in `vendor/`. You can install it in Chrome directly from the extracted project folder. Node.js and `npm install` are only needed to rebuild the bundle or run the tests.

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode**, click **Load unpacked**, and select this folder.
3. Open this extension's **Details** and enable **Allow access to file URLs**.
4. Drag a `.md` file into Chrome (or open its `file:///…/document.md` URL). Refresh any already-open Markdown tab.

## Features

- Automatically opens markdown viewer on markdown files
- Drafts autosave in the current Chrome profile and appear under **Drafts** in the toolbar menu after Chrome restarts. Wait for **Draft saved** before quitting.
- View recently opened files
- Folder file lists are cached for the browser session. Use **Refresh folder** to rescan after adding, deleting, or renaming files.
- Hover over subfolders to open cascading side menus. Click a folder to make it the main menu. Reopening the menu resets to the current file’s folder. Use arrow keys to navigate and Escape to close a level.
- The main folder list has parent-folder and reload icons in its footer. Cascading subfolders have no reload controls.
- Obsidian-style `[[note]]` links open local Markdown notes, including paths relative to an ancestor folder. In Edit mode, Command-click opens a link.
- Opening another file updates the browser URL. Reload, Back, and Forward keep the correct file and restore its saved draft.
- Private notes between `%%` markers stay in the Markdown and remain visible in Edit mode; Read mode and printing hide them.
- Live Preview editor
- Centered document zoom and a light/dark toggle that follows your system until you choose a theme.
- Single line breaks stay visible. Use `\newpage` or `{{< pagebreak >}}` on its own line to start a new printed page.
- Markdown tables preview row by row. Click a row or move the caret into it to edit its Markdown.
- new table column created when pressing tab after writing: `| column 1 `
- table header is established after pressing enter on a row of new table cells.
- Click task checkboxes in Read or Edit mode to update the Markdown. Typing `- []` or `-[]` expands to `- [ ]`.
- Extended syntax includes footnotes, heading IDs, definition lists, emoji shortcodes, highlights, subscripts, superscripts, automatic links, and syntax highlighting for fenced code blocks in Read mode.
- Inline images with `![[image.jpg]]`. Use a path relative, an absolute local path, or an HTTP(S) image URL.
- Print Button with PDF Export
- Save As and download options
- Offline Support

