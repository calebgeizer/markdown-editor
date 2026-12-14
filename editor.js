import { EditorState, EditorSelection, Prec, StateField, Text } from '@codemirror/state';
import { EditorView, Decoration, ViewPlugin, WidgetType, keymap, drawSelection } from '@codemirror/view';
import {
  cursorGroupLeft, cursorGroupRight, cursorLineUp, cursorLineDown,
  defaultKeymap, history, historyKeymap, indentWithTab,
  selectGroupLeft, selectGroupRight, selectLineUp, selectLineDown
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import scrollbarStyles from './scrollbars.css';
export { scrollbarStyles };
import { createInlineImage, matchInlineImage } from './inline-image.js';
import { codeHighlightRanges, headingIdPattern, highlightPattern, shortcodeEmoji, wikiLinkPattern, notePattern } from './extended-markdown.js';

export { createInlineImage, localFileUrl, matchInlineImage } from './inline-image.js';
import { delimitedRows } from './pasted-table.js';
import { showMermaid } from './mermaid-preview.js';

import { pastedSvg, showSvg } from './svg-preview.js';
export { showMermaid } from './mermaid-preview.js';
export { showSvg } from './svg-preview.js';
export { extendedMarkdown } from './extended-markdown.js';
export { paginateFootnotes } from './print-layout.js';

export const pageBreakStart = /^ {0,3}(?:\\newpage|\{\{<[ \t]*pagebreak[ \t]*>\}\})[ \t]*(?:\n|$)/;
export const pageBreakLine = /^ {0,3}(?:\\newpage|\{\{<[ \t]*pagebreak[ \t]*>\}\})[ \t]*$/m;
const pageBreakSyntax = {
  defineNodes:[{ name:'PageBreak', block:true }],
  parseBlock:[{
    name:'PageBreak',
    before:'HorizontalRule',
    endLeaf(_context, line) { return pageBreakLine.test(line.text.slice(line.pos)); },
    parse(context, line) {
      if (!pageBreakLine.test(line.text.slice(line.pos))) return false;
      const from = context.lineStart + line.pos;
      const to = context.lineStart + line.text.length;
      context.nextLine();
      context.addElement(context.elt('PageBreak', from, to));
      return true;
    }
  }]
};

const inlineImageSyntax = {
  defineNodes:['InlineImage'],
  parseInline:[{
    name:'InlineImage',
    before:'Image',
    parse(context, next, position) {
      if (next !== 33 || context.slice(position, position + 3) !== '![[') return -1;
      const match = matchInlineImage(context.slice(position, context.end));
      return match ? context.addElement(context.elt('InlineImage', position, position + match.raw.length)) : -1;
    }
  }]
};

const bareTaskSyntax = {
  parseBlock:[{
    name:'BareTask',
    after:'TaskList',
    leaf(context, leaf) {
      if (!/^\[[ xX]\]$/.test(leaf.content) || context.parentType().name !== 'ListItem') return null;
      return {
        nextLine() { return false; },
        finish(context, leaf) {
          const marker = context.elt('TaskMarker', leaf.start, leaf.start + 3);
          context.addLeafElement(leaf, context.elt('Task', leaf.start, leaf.start + leaf.content.length, [marker]));
          return true;
        }
      };
    }
  }]
};

const highlightSyntax = {
  defineNodes:['Highlight', 'HighlightMark'],
  parseInline:[{
    name:'Highlight',
    parse(context, next, from) {
      if (next !== 61 || context.char(from + 1) !== 61) return -1;
      const match = highlightPattern.exec(context.slice(from, context.end));
      if (!match) return -1;
      const to = from + match[0].length;
      return context.addElement(context.elt('Highlight', from, to, [
        context.elt('HighlightMark', from, from + 2),
        ...context.parser.parseInline(match[1], from + 2),
        context.elt('HighlightMark', to - 2, to)
      ]));
    }
  }]
};

const wikiSyntax = {
  defineNodes:['WikiLink', 'PrivateNote'],
  parseInline:[{
    name:'WikiLink', before:'Link',
    parse(context, next, from) {
      if (next !== 91) return -1;
      const match = wikiLinkPattern.exec(context.slice(from, context.end));
      return match ? context.addElement(context.elt('WikiLink', from, from + match[0].length)) : -1;
    }
  }, {
    name:'PrivateNote', before:'Emphasis',
    parse(context, next, from) {
      if (next !== 37) return -1;
      const match = notePattern.exec(context.slice(from, context.end));
      return match ? context.addElement(context.elt('PrivateNote', from, from + match[0].length)) : -1;
    }
  }]
};
const markdownExtensions = [inlineImageSyntax, wikiSyntax, pageBreakSyntax, bareTaskSyntax, highlightSyntax];
const taskParser = markdownLanguage.parser.configure(markdownExtensions);

function taskBullet(marker) {
  const bullet = marker.parent?.prevSibling;
  return bullet?.name === 'ListMark' ? bullet : null;
}

export function taskSourcePositions(source) {
  const normalized = source.replace(/\r\n?/g, '\n');
  const crlf = source.matchAll(/\r\n/g);
  let nextBreak = crlf.next(), extra = 0;
  const positions = [];
  taskParser.parse(normalized).iterate({
    enter(node) {
      if (node.name !== 'TaskMarker' || !taskBullet(node.node)) return;
      while (!nextBreak.done && nextBreak.value.index < node.from + extra) {
        extra++;
        nextBreak = crlf.next();
      }
      const end = normalized.indexOf('\n', node.from);
      positions.push({
        from:node.from,
        sourceFrom:node.from + extra,
        marker:normalized.slice(node.from, end < 0 ? undefined : end).trimEnd()
      });
    }
  });
  return positions;
}

const normalizeTaskShorthand = EditorState.transactionFilter.of(transaction => {
  if (!transaction.docChanged) return transaction;
  const doc = transaction.newDoc;
  let tree;
  const changes = new Map();
  transaction.changes.iterChangedRanges((_from, _to, start, end) => {
    const lastLine = doc.lineAt(end).number;
    for (let number = doc.lineAt(start).number; number <= lastLine; number++) {
      const line = doc.line(number);
      const match = /^([ \t]*(?:>[ \t]*)*[-+*])([ \t]*)\[\](?=[ \t]|$)/.exec(line.text);
      if (!match) continue;
      const from = line.from + match[1].length;
      tree ??= taskParser.parse(doc.toString());
      let node = tree.resolveInner(from, 1);
      while (node && !/^(?:FencedCode|CodeBlock|HTMLBlock)$/.test(node.name)) node = node.parent;
      if (!node) changes.set(from, { from, to:line.from + match[0].length, insert:' [ ]' });
    }
  });
  return changes.size ? [transaction, { changes:[...changes.values()], sequential:true }] : transaction;
});

class Bullet extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.textContent = '•';
    span.className = 'md-bullet';
    return span;
  }
}

class PageBreakPreview extends WidgetType {
  toDOM() {
    const label = document.createElement('span');
    label.className = 'md-page-break';
    label.textContent = 'Page break';
    return label;
  }
  ignoreEvent(event) { return event.type !== 'mousedown'; }
}

class Task extends WidgetType {
  constructor(from, checked) { super(); this.from = from; this.checked = checked; }
  eq(other) { return this.from === other.from && this.checked === other.checked; }
  toDOM(view) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.className = 'md-task';
    input.setAttribute('aria-label', 'Toggle task');
    input.addEventListener('mousedown', event => event.preventDefault());
    input.addEventListener('change', () => {
      view.dispatch({ changes:{ from:this.from + 1, to:this.from + 2, insert:input.checked ? 'x' : ' ' } });
    });
    return input;
  }
}

class EmojiPreview extends WidgetType {
  constructor(emoji) { super(); this.emoji = emoji; }
  eq(other) { return this.emoji === other.emoji; }
  toDOM() {
    const span = document.createElement('span');
    span.textContent = this.emoji;
    return span;
  }
  ignoreEvent(event) { return event.type !== 'mousedown'; }
}

class InlineImage extends WidgetType {
  constructor(from, target, baseUrl, render) {
    super();
    this.from = from;
    this.target = target;
    this.baseUrl = baseUrl;
    this.render = render;
  }
  eq(other) { return this.from === other.from && this.target === other.target && this.baseUrl === other.baseUrl; }
  toDOM(view) {
    let element;
    if (this.render) {
      const content = this.render(this.target, this.baseUrl);
      element = content.childNodes.length === 1 && content.firstElementChild;
      if (!element) {
        element = document.createElement('span');
        element.append(content);
      }
    } else {
      element = createInlineImage(this.target, this.baseUrl);
    }
    element.addEventListener('mousedown', event => event.preventDefault());
    element.addEventListener('click', () => {
      view.dispatch({ selection:{ anchor:this.from + 2 } });
      view.focus();
    });
    return element;
  }
}

class DiagramPreview extends WidgetType {
  constructor(language, source, from) {
    super();
    this.language = language;
    this.source = source;
    this.from = from;
  }
  eq(other) { return this.language === other.language && this.source === other.source && this.from === other.from; }
  toDOM(view) {
    const diagram = document.createElement('div');
    diagram.className = `md-diagram md-${this.language}`;
    diagram.addEventListener('mousedown', event => event.preventDefault());
    diagram.addEventListener('click', () => {
      view.dispatch({ selection:{ anchor:this.from } });
      view.focus();
    });
    const show = this.language === 'svg' ? showSvg : showMermaid;
    show(diagram, this.source);
    return diagram;
  }
}

// A block replacement belongs in a state field so CodeMirror can measure its height.
function diagramBlocks(state) {
  const ranges = [];
  syntaxTree(state).iterate({
    enter({ name, node }) {
      if (name !== 'FencedCode') return;
      const info = node.getChild('CodeInfo');
      const language = info && /^(mermaid|svg)(?:\s|$)/i.exec(state.doc.sliceString(info.from, info.to))?.[1].toLowerCase();
      if (!language) return false;
      const closing = node.lastChild;
      if (closing?.name !== 'CodeMark' || closing.from <= info.to) return false;
      const from = state.doc.lineAt(node.from).from;
      const to = state.doc.lineAt(node.to).to;
      if (state.selection.ranges.some(range => range.from <= to && range.to >= from)) return false;
      const source = node.getChildren('CodeText').map(part => state.doc.sliceString(part.from, part.to)).join('');
      ranges.push(Decoration.replace({ block:true, widget:new DiagramPreview(language, source, node.from) }).range(from, to));
      return false;
    }
  });
  return Decoration.set(ranges);
}

const diagramPreview = StateField.define({
  create:diagramBlocks,
  update(blocks, transaction) {
    return transaction.docChanged || transaction.selection || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      ? diagramBlocks(transaction.state) : blocks;
  },
  provide:field => EditorView.decorations.from(field)
});

function enterHiddenLine(view, forward) {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(range.head);
  const adjacent = line.number + (forward ? 1 : -1);
  if (adjacent < 1 || adjacent > state.doc.lines) return false;
  const next = state.doc.line(adjacent);
  const contentStart = next.from + next.text.length - next.text.trimStart().length;
  const node = syntaxTree(state).resolveInner(contentStart, 1);
  let hidden = node.name === 'TableDelimiter' && node.parent?.name === 'Table';
  if (!hidden) state.field(diagramPreview).between(next.from, next.to, () => { hidden = true; });
  if (!hidden) return false;
  const moved = view.moveVertically(range, forward);
  if (moved.head !== range.head && state.doc.lineAt(moved.head).number === line.number) return false;
  const anchor = Math.min(next.from + range.head - line.from, next.to);
  view.dispatch({ selection:{ anchor }, scrollIntoView:true, userEvent:'select' });
  return true;
}

function tableAlignments(state, table) {
  const delimiter = table.getChild('TableDelimiter');
  return state.sliceDoc(delimiter.from, delimiter.to).trim().replace(/^\||\|$/g, '').split('|').map(value => {
    const marker = value.trim();
    if (!marker.endsWith(':')) return 'left';
    return marker.startsWith(':') ? 'center' : 'right';
  });
}

function tablePipes(source) {
  const pipes = [];
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '|' && !escaped) pipes.push(index);
    escaped = char === '\\' && !escaped;
  }
  return pipes;
}

function tableCellRanges(source) {
  const pipes = tablePipes(source);
  let from = 0, to = source.length;
  if (pipes.length && !source.slice(0, pipes[0]).trim()) from = pipes.shift() + 1;
  if (pipes.length && !source.slice(pipes.at(-1) + 1).trim()) to = pipes.pop();
  return [...pipes, to].map(end => {
    const range = { from, to:end };
    from = end + 1;
    return range;
  });
}

function rowCells(source) {
  return tableCellRanges(source).map(({ from, to }) => source.slice(from, to).trim());
}

function formatTableRow(cells) {
  return `| ${cells.join(' | ')} |`;
}

function separatorCells(source) {
  if (/^(?: {4}| {0,3}\t)/.test(source)) return null;
  const cells = rowCells(source);
  const markers = cells.flatMap(cell => cell.split(/[ \t]+/));
  return markers.every(marker => /^:?-+:?$/.test(marker)) ? markers : null;
}

function isTableRow(source) {
  return !/^(?: {4}| {0,3}(?:\t|>|#{1,6}[ \t]|[-+*][ \t]|\d{1,9}[.)][ \t]))/.test(source) &&
    tablePipes(source).length > 0;
}

function isLiteralBlock(tree, line) {
  const position = line.from + line.text.length - line.text.trimStart().length;
  let node = tree.resolveInner(position, 1);
  while (node) {
    if (/^(?:FencedCode|CodeBlock|HTMLBlock)$/.test(node.name)) return true;
    node = node.parent;
  }
  return false;
}

function findTableDivider(doc, number) {
  const first = Math.min(number + 1, doc.lines);
  for (let current = first; current > 1; current--) {
    const line = doc.line(current);
    const header = doc.line(current - 1);
    if (isTableRow(header.text) && !separatorCells(header.text) && separatorCells(line.text)) return line;
    if (current <= number && !isTableRow(line.text)) break;
  }
  return null;
}

const repairTableSyntax = EditorState.transactionFilter.of(transaction => {
  if (transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return transaction;
  const { startState, newDoc, newSelection, changes } = transaction;
  const lines = new Set();
  const expandedRows = new Set();
  if (transaction.docChanged && transaction.isUserEvent('input')) {
    changes.iterChangedRanges((oldFrom, oldTo, from, to) => {
      const next = newDoc.lineAt(from);
      const first = next.number, last = newDoc.lineAt(to).number;
      if (first === last) {
        const previous = startState.doc.lineAt(oldFrom);
        if (oldTo <= previous.to && rowCells(next.text).length > rowCells(previous.text).length) {
          const start = previous.from + previous.text.length - previous.text.trimStart().length;
          let row = syntaxTree(startState).resolveInner(start, 1);
          while (row && row.name !== 'TableRow') row = row.parent;
          if (row) expandedRows.add(first);
        }
        if (!expandedRows.has(first) && !transaction.isUserEvent('input.paste')) return;
      }
      for (let n = first; n <= last; n++) lines.add(n);
    });
  }
  if (!lines.size && transaction.selection) {
    const oldLine = newDoc.lineAt(changes.mapPos(startState.selection.main.head));
    if (oldLine.number !== newDoc.lineAt(newSelection.main.head).number) lines.add(oldLine.number);
  }
  if (!lines.size) return transaction;

  const updates = new Map();
  let tree;
  const pad = (cells, count, value) => {
    while (cells.length < count) cells.push(value);
    return cells;
  };
  function repair(line, cells, force = false) {
    const source = line.text.trim();
    if (force || !source.startsWith('|') || tablePipes(source).at(-1) !== source.length - 1) {
      updates.set(line.from, { from:line.from, to:line.to, insert:formatTableRow(cells) });
    }
  }
  for (const number of lines) {
    const line = newDoc.line(number);
    if (!isTableRow(line.text) && !separatorCells(line.text)) continue;
    const divider = findTableDivider(newDoc, number);
    if (!divider) continue;
    const header = newDoc.line(divider.number - 1);
    tree ??= transaction.docChanged ? taskParser.parse(newDoc.toString()) : syntaxTree(startState);
    if (isLiteralBlock(tree, header) || isLiteralBlock(tree, line)) continue;
    const labels = rowCells(header.text), markers = separatorCells(divider.text);
    const extraWidth = expandedRows.has(number) && number > divider.number ? rowCells(line.text).length : 0;
    const width = Math.max(labels.length, markers.length, extraWidth);
    const shortHeader = labels.length < width;
    repair(header, pad(labels, width, ''), shortHeader);
    const brokenDivider = markers.length < width || markers.length !== rowCells(divider.text).length;
    repair(divider, pad(markers.map(marker => marker.replace(/-+/, dashes => dashes.padEnd(3, '-'))), width, '---'), brokenDivider);
    if (number > divider.number && !expandedRows.has(number) && isTableRow(line.text) && !separatorCells(line.text)) {
      const cells = rowCells(line.text);
      repair(line, pad(cells, width, ''), cells.length < width);
    }
  }
  return updates.size ? [transaction, { changes:[...updates.values()], sequential:true }] : transaction;
});

function tableKey(view, key) {
  const { state } = view;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const tree = syntaxTree(state);
  if (!isTableRow(line.text) || isLiteralBlock(tree, line) || separatorCells(line.text)) return false;
  const divider = findTableDivider(state.doc, line.number);
  if (!divider && !/^ {0,3}\|/.test(line.text)) return false;
  const cells = rowCells(line.text);

  if (key === 'Tab') {
    const next = tableCellRanges(line.text).slice(1).find(cell => cell.from > head - line.from);
    if (next) {
      const leadingSpace = line.text[next.from] === ' ' ? 1 : 0;
      view.dispatch({ selection:{ anchor:line.from + next.from + leadingSpace }, scrollIntoView:true });
      return true;
    }
    const end = line.text.trimEnd().length;
    const closed = tablePipes(line.text).at(-1) === end - 1;
    const insert = closed ? '  |' : ' |  |';
    const changes = [{ from:line.from + end, to:line.to, insert }];
    if (divider && line.number > divider.number) {
      const header = state.doc.line(divider.number - 1);
      const labels = rowCells(header.text), markers = separatorCells(divider.text);
      const width = cells.length + 1;
      if (width > Math.max(labels.length, markers.length)) {
        while (labels.length < width) labels.push('');
        while (markers.length < width) markers.push('---');
        changes.push({ from:header.from, to:header.to, insert:formatTableRow(labels) });
        changes.push({ from:divider.from, to:divider.to, insert:formatTableRow(markers) });
      }
    }
    const changeSet = state.changes(changes);
    view.dispatch({
      changes:changeSet,
      selection:{ anchor:changeSet.mapPos(line.from + end, -1) + insert.length - 2 },
      userEvent:'input', scrollIntoView:true
    });
    return true;
  }

  if (divider || !cells.some(Boolean)) return false;
  const header = formatTableRow(cells);
  const separator = formatTableRow(cells.map(() => '---'));
  const row = formatTableRow(cells.map(() => ''));
  view.dispatch({
    changes:{ from:line.from, to:line.to, insert:[header, separator, row].join(state.lineBreak) },
    selection:{ anchor:line.from + header.length + separator.length + 4 },
    userEvent:'input', scrollIntoView:true
  });
  return true;
}

function removeEmptyTableColumn(view, backward) {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (ranges.length !== 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  if (!isTableRow(line.text) || separatorCells(line.text) || isLiteralBlock(syntaxTree(state), line)) return false;
  const cells = tableCellRanges(line.text);
  const offset = main.head - line.from;
  const column = cells.findIndex(({ from, to }) =>
    line.text[to] === '|' && offset >= from && offset <= to + (backward ? 1 : 0) &&
    !line.text.slice(from, to).trim());
  if (column < 0 || cells.length < 2) return false;

  const divider = findTableDivider(state.doc, line.number);
  const rows = divider ? [] : [line];
  if (divider) {
    const header = state.doc.line(divider.number - 1);
    if (rowCells(header.text).length < 2 || !separatorCells(divider.text)[column]) return false;
    rows.push(header);
    for (let number = divider.number + 1; number <= state.doc.lines; number++) {
      const row = state.doc.line(number);
      if (!isTableRow(row.text)) break;
      rows.push(row);
    }
  } else if (!/^ {0,3}\|/.test(line.text)) {
    return false;
  }
  if (rows.some(row => rowCells(row.text)[column])) return false;

  const dividerRanges = divider && tableCellRanges(divider.text);
  const markers = divider && separatorCells(divider.text);
  if (divider && dividerRanges.length === markers.length) rows.push(divider);
  const changes = [];
  for (const row of rows) {
    const cell = tableCellRanges(row.text)[column];
    if (!cell) continue;
    const closingPipe = row.text[cell.to] === '|' ? 1 : 0;
    changes.push({ from:row.from + cell.from, to:row.from + cell.to + closingPipe });
  }
  if (divider && dividerRanges.length !== markers.length) {
    markers.splice(column, 1);
    changes.push({ from:divider.from, to:divider.to, insert:formatTableRow(markers) });
  }
  const changeSet = state.changes(changes);
  view.dispatch({
    changes:changeSet,
    selection:{ anchor:changeSet.mapPos(line.from + cells[column].from, -1) },
    userEvent:backward ? 'delete.backward' : 'delete.forward',
    scrollIntoView:true
  });
  return true;
}

function tableCells(state, row) {
  const source = state.sliceDoc(row.from, row.to);
  return tableCellRanges(source).map(({ from, to }) => {
    const raw = source.slice(from, to);
    const start = raw.trimStart();
    return { from:row.from + from + raw.length - start.length, text:start.trimEnd().replace(/\\\|/g, '|') };
  });
}

const extendTableAlignment = EditorState.transactionFilter.of(transaction => {
  if (!transaction.docChanged || !transaction.isUserEvent('input')) return transaction;
  const { startState, changes, newDoc } = transaction;
  const tree = syntaxTree(startState);
  const headers = new Map();
  changes.iterChangedRanges((from, to) => {
    for (const side of [1, -1]) {
      let node = tree.resolveInner(from, side);
      while (node && node.name !== 'TableHeader') node = node.parent;
      if (node && from >= node.from && to <= node.to) {
        headers.set(node.from, node);
        break;
      }
    }
  });

  const updates = [];
  for (const header of headers.values()) {
    const previous = startState.sliceDoc(header.from, header.to);
    const nextFrom = changes.mapPos(header.from, -1);
    const next = newDoc.sliceString(nextFrom, changes.mapPos(header.to, 1));
    if (next.includes('\n')) continue;
    const oldColumns = tableCellRanges(previous), newColumns = tableCellRanges(next);
    if (newColumns.length <= oldColumns.length) continue;

    const divider = header.parent.getChild('TableDelimiter');
    const dividerFrom = changes.mapPos(divider.from, -1), dividerTo = changes.mapPos(divider.to, 1);
    const source = startState.sliceDoc(divider.from, divider.to);
    if (newDoc.sliceString(dividerFrom, dividerTo) !== source) continue;
    const markers = tableCellRanges(source);
    if (markers.length !== oldColumns.length) continue;

    const beforePipe = /[ \t]\|/.test(source) ? ' ' : '';
    const afterPipe = /\|[ \t]/.test(source) ? ' ' : '';
    const cells = newColumns.map(() => afterPipe + '---' + beforePipe);
    // Keep each existing alignment with its original header text when a column is inserted.
    let index = 0;
    oldColumns.forEach((column, oldIndex) => {
      const text = previous.slice(column.from, column.to);
      const start = header.from + column.from + text.length - text.trimStart().length;
      const position = changes.mapPos(start, 1) - nextFrom;
      const remaining = oldColumns.length - oldIndex;
      while (index + remaining < newColumns.length && newColumns[index].to < position) index++;
      const marker = markers[oldIndex];
      cells[index++] = source.slice(marker.from, marker.to);
    });
    const insert = source.slice(0, markers[0].from) + cells.join('|') + source.slice(markers.at(-1).to);
    updates.push({ from:dividerFrom, to:dividerTo, insert });
  }
  return updates.length ? [transaction, { changes:updates, sequential:true }] : transaction;
});

const tablePositions = new WeakMap();

class TableRowPreview extends WidgetType {
  constructor(state, row, baseUrl, renderCell) {
    super();
    this.from = row.from;
    this.source = state.sliceDoc(row.from, row.to);
    this.kind = row.name;
    this.baseUrl = baseUrl;
    this.renderCell = renderCell;
    this.alignments = this.kind === 'TableDelimiter' ? [] : tableAlignments(state, row.parent);
    this.cells = this.alignments.length ? tableCells(state, row) : [];
  }
  eq(other) {
    return this.from === other.from && this.source === other.source && this.kind === other.kind &&
      this.baseUrl === other.baseUrl && this.alignments.join() === other.alignments.join();
  }
  ignoreEvent(event) {
    return event.type !== 'mousedown' || Boolean(event.metaKey && event.target.closest?.('a[href]'));
  }
  toDOM(view) {
    const row = document.createElement('span');
    tablePositions.set(row, this.from);
    if (this.kind === 'TableDelimiter') {
      row.className = 'md-table-divider-widget';
      row.title = 'Edit table alignment';
    } else {
      row.className = this.kind === 'TableHeader' ? 'md-table-row md-table-header' : 'md-table-row';
      row.style.gridTemplateColumns = `repeat(${this.alignments.length}, minmax(0, 1fr))`;
      this.alignments.forEach((alignment, index) => {
        const cell = document.createElement('span');
        cell.className = 'md-table-cell';
        cell.style.textAlign = alignment;
        const source = this.cells[index];
        tablePositions.set(cell, source?.from ?? this.from + this.source.length);
        if (source?.text) cell.append(this.renderCell(source.text, this.baseUrl));
        row.append(cell);
      });
    }
    row.addEventListener('click', event => {
      if (event.metaKey && event.target.closest?.('a[href]')) return;
      event.preventDefault();
      // Touch interaction can reach click without starting CodeMirror's mouse selection.
      if (!row.isConnected) return;
      const anchor = tablePosition(event) ?? this.from;
      view.dispatch({ selection:{ anchor } });
      view.focus();
    });
    return row;
  }
}

function tablePosition(event) {
  for (const target of event.composedPath()) {
    const position = tablePositions.get(target);
    if (position !== undefined) return position;
  }
}

function tableMouseSelection(view, event) {
  let anchor = tablePosition(event);
  if (event.button !== 0 || anchor === undefined) return null;
  let startingSelection = view.state.selection;
  return {
    get(currentEvent, extend, multiple) {
      const head = currentEvent === event ? anchor :
        tablePosition(currentEvent) ?? view.posAtCoords({ x:currentEvent.clientX, y:currentEvent.clientY }, false) ?? anchor;
      const range = EditorSelection.range(extend ? startingSelection.main.anchor : anchor, head);
      return multiple ? startingSelection.addRange(range) : EditorSelection.create([range]);
    },
    update(update) {
      if (!update.docChanged) return;
      anchor = update.changes.mapPos(anchor);
      startingSelection = startingSelection.map(update.changes);
    }
  };
}

function decorations(view, imageBaseUrl, renderCell, codeHighlights) {
  const { state } = view;
  const ranges = [], lines = new Map();
  const selections = state.selection.ranges.filter(range => !range.empty);
  const selectedLines = state.selection.ranges.map(range => ({
    from:state.doc.lineAt(range.from).from, to:state.doc.lineAt(range.to).to
  }));
  const active = (from, to) => selectedLines.some(line => from <= line.to && to >= line.from);
  // Keep completed syntax visible while the caret is directly after its closing marker.
  const revealInlineSource = (from, to) => state.selection.ranges.some(range =>
    range.empty ? range.head > from && range.head <= to : range.from < to && range.to > from);
  const revealTaskSource = (from, to) => state.selection.ranges.some(range =>
    range.empty ? range.head >= from && range.head < to : range.from < to && range.to > from);
  const lineClass = (position, name) => {
    const from = state.doc.lineAt(position).from;
    if (!lines.has(from)) lines.set(from, new Set());
    lines.get(from).add(name);
  };
  const mark = (from, to, name, attributes) => {
    if (from < to) ranges.push(Decoration.mark({ class:name, attributes }).range(from, to));
  };
  const hide = (from, to, widget, reveal = active(from, to)) => {
    if (from >= to) return;
    if (reveal) mark(from, to, 'md-syntax');
    else ranges.push(Decoration.replace(widget ? { widget } : {}).range(from, to));
  };
  const hideMultiline = (from, to, reveal) => {
    // View-plugin replacements cannot span a line break.
    for (let start = from; start < to;) {
      const end = Math.min(state.doc.lineAt(start).to, to);
      hide(start, end, undefined, reveal);
      start = end + 1;
    }
  };

  for (const visible of view.visibleRanges) syntaxTree(state).iterate({
    from:visible.from, to:visible.to,
    enter(cursor) {
      const node = cursor.node, { name, from, to } = node;
      if (name === 'WikiLink') {
        const source = state.sliceDoc(from, to);
        const alias = source.indexOf('|');
        const labelFrom = alias < 0 ? from + 2 : from + alias + 1;
        hide(from, labelFrom, undefined, revealInlineSource(from, to));
        hide(to - 2, to, undefined, revealInlineSource(from, to));
        mark(labelFrom, to - 2, 'md-link', { 'data-md-link':source, title:'⌘-click to open link' });
        return false;
      }
      if (name === 'PrivateNote') {
        mark(from, to, 'md-private-note');
        return false;
      }
      if ((name === 'TableHeader' || name === 'TableRow' || name === 'TableDelimiter') && node.parent?.name === 'Table') {
        if (active(from, to)) {
          lineClass(from, 'md-table-source');
        } else {
          if (name === 'TableDelimiter') lineClass(from, 'md-table-divider');
          const widget = new TableRowPreview(state, node, imageBaseUrl, renderCell);
          ranges.push(Decoration.replace({ widget }).range(from, to));
        }
        return false;
      }
      const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
      if (heading) {
        lineClass(from, `md-h${heading[1]}`);
        const lineEnd = state.doc.lineAt(from).to;
        const end = node.lastChild?.name === 'HeaderMark' && node.lastChild.from > from ? node.lastChild.from : lineEnd;
        const text = state.sliceDoc(from, end).trimEnd();
        const id = headingIdPattern.exec(text);
        if (id) hide(from + id.index, from + text.length);
      }
      if (name === 'HeaderMark') {
        // Consume the separating space too, so hidden heading markers do not indent text.
        let end = to;
        if (state.sliceDoc(end, end + 1) === ' ') end++;
        hide(from, end);
      }
      const emphasisClass = { StrongEmphasis:'md-bold', Emphasis:'md-italic', Strikethrough:'md-strike' }[name];
      if (emphasisClass) mark(from, to, emphasisClass);
      if (name === 'InlineCode') {
        const start = node.firstChild.to, end = node.lastChild.from;
        mark(start, end, 'md-inline-code');
        // Paint the code background only where it won't cover CodeMirror's selection layer.
        let position = start;
        for (const selection of selections) {
          if (selection.to <= position) continue;
          if (selection.from >= end) break;
          mark(position, selection.from, 'md-inline-code-background');
          position = Math.min(end, selection.to);
        }
        mark(position, end, 'md-inline-code-background');
      }
      if (/^(?:Emphasis|Strikethrough|Highlight|Subscript|Superscript)Mark$/.test(name) ||
          (name === 'CodeMark' && node.parent?.name === 'InlineCode')) {
        hide(from, to, undefined, revealInlineSource(node.parent.from, node.parent.to));
      }
      if (name === 'Highlight' || name === 'Subscript' || name === 'Superscript') {
        mark(from, to, `md-${name.toLowerCase()}`);
      }
      if (name === 'Emoji') {
        const emoji = shortcodeEmoji(state.sliceDoc(from, to));
        if (emoji) hide(from, to, new EmojiPreview(emoji), revealInlineSource(from, to));
      }
      if (name === 'ListMark') {
        const task = node.nextSibling?.getChild('TaskMarker');
        if (task) {
          hide(from, task.from, undefined, revealTaskSource(from, task.to));
        } else if (!/^\d/.test(state.sliceDoc(from, to))) hide(from, to, new Bullet(), revealInlineSource(from, to));
      }
      if (name === 'TaskMarker') {
        const bullet = taskBullet(node);
        if (bullet) hide(from, to, new Task(from, /x/i.test(state.sliceDoc(from, to))), revealTaskSource(bullet.from, to));
      }
      if (name === 'QuoteMark') { lineClass(from, 'md-quote'); hide(from, to); }
      if (name === 'InlineImage') {
        const { target } = matchInlineImage(state.sliceDoc(from, to));
        hide(from, to, new InlineImage(from, target, imageBaseUrl), revealInlineSource(from, to));
        return false;
      }
      if (name === 'Link' || name === 'Image') {
        const opening = node.firstChild;
        const closing = node.lastChild;
        const labelEnd = node.getChild('LinkMark', 'LinkMark');
        const inline = closing?.name === 'LinkMark' && state.sliceDoc(closing.from, closing.to) === ')';
        // An unfinished inline link can parse as a shortcut reference followed by '('.
        if (!inline && state.sliceDoc(to, to + 1) === '(') return;
        if (name === 'Image' && inline && state.doc.lineAt(from).to >= to) {
          hide(from, to, new InlineImage(from, state.sliceDoc(from, to), imageBaseUrl, renderCell), revealInlineSource(from, to));
          return false;
        }
        if (opening?.name === 'LinkMark' && labelEnd) {
          const reveal = revealInlineSource(from, to);
          hide(opening.from, opening.to, undefined, reveal);
          hideMultiline(labelEnd.from, to, reveal);
          mark(opening.to, labelEnd.from, name === 'Link' ? 'md-link' : 'md-image', name === 'Link' && inline ? {
            'data-md-link':state.sliceDoc(from, to),
            title:'⌘-click to open link'
          } : undefined);
        }
      }
      if (name === 'Escape') hide(from, from + 1, undefined, revealInlineSource(from, to));
      if (name === 'Autolink') {
        const reveal = revealInlineSource(from, to);
        hide(from, from + 1, undefined, reveal);
        hide(to - 1, to, undefined, reveal);
      }
      if (name === 'Autolink' || (name === 'URL' && node.parent?.name !== 'Link' && node.parent?.name !== 'Image')) {
        mark(from, to, 'md-link', {
          'data-md-link':state.sliceDoc(from, to),
          title:'⌘-click to open link'
        });
        return false;
      }
      if (name === 'FencedCode' || name === 'CodeBlock') {
        const first = state.doc.lineAt(Math.max(from, visible.from));
        const last = state.doc.lineAt(Math.min(to, visible.to));
        for (let number = first.number; number <= last.number; number++) lineClass(state.doc.line(number).from, 'md-code-line');
        const info = node.getChild('CodeInfo');
        if (info || name === 'FencedCode') {
          if (!codeHighlights.has(from)) {
            const parts = node.getChildren('CodeText');
            const source = parts.map(part => state.doc.sliceString(part.from, part.to)).join('');
            const tokens = codeHighlightRanges(source, info && state.sliceDoc(info.from, info.to));
            const highlights = [];
            let offset = 0;
            for (const part of parts) {
              const end = offset + part.to - part.from;
              for (const token of tokens) {
                if (token.from >= end || token.to <= offset) continue;
                highlights.push({
                  from:part.from + Math.max(token.from - offset, 0),
                  to:part.from + Math.min(token.to, end) - offset,
                  className:token.className
                });
              }
              offset = end;
            }
            codeHighlights.set(from, highlights);
          }
          for (const range of codeHighlights.get(from)) {
            mark(Math.max(range.from, visible.from), Math.min(range.to, visible.to), range.className);
          }
        }
      }
      if (name === 'CodeInfo' || (name === 'CodeMark' && node.parent?.name === 'FencedCode')) hide(from, to);
      if (name === 'HorizontalRule') {
        hide(from, to);
        lineClass(from, 'md-rule');
      }
      if (name === 'PageBreak') hide(from, to, new PageBreakPreview());
    }
  });
  for (const [from, names] of lines) ranges.push(Decoration.line({ class:[...names].join(' ') }).range(from));
  return Decoration.set(ranges, true);
}

function livePreview(getImageBaseUrl, renderCell) {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.imageBaseUrl = getImageBaseUrl();
      this.codeHighlights = new Map();
      this.decorations = decorations(view, this.imageBaseUrl, renderCell, this.codeHighlights);
    }
    update(update) {
      const baseUrl = getImageBaseUrl();
      const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
      if (update.docChanged || treeChanged) this.codeHighlights.clear();
      if (baseUrl !== this.imageBaseUrl || update.docChanged || update.selectionSet || update.viewportChanged ||
          treeChanged) {
        this.imageBaseUrl = baseUrl;
        this.decorations = decorations(update.view, baseUrl, renderCell, this.codeHighlights);
      }
    }
  }, { decorations:plugin => plugin.decorations });
}

function toggleInline(delimiter, nodeName) {
  return view => {
    const { state } = view;
    const range = state.selection.main;
    let node = syntaxTree(state).resolveInner(range.head, -1);
    while (node && node.name !== nodeName) node = node.parent;
    if (node && range.from >= node.from && range.to <= node.to) {
      const first = node.firstChild, last = node.lastChild;
      if (first && last && first !== last) {
        const changes = state.changes([{ from:first.from, to:first.to }, { from:last.from, to:last.to }]);
        view.dispatch({
          changes,
          selection:EditorSelection.range(changes.mapPos(range.anchor, 1), changes.mapPos(range.head, -1))
        });
        return true;
      }
    }
    view.dispatch({
      changes:{ from:range.from, to:range.to, insert:delimiter + state.sliceDoc(range.from, range.to) + delimiter },
      selection:EditorSelection.range(range.from + delimiter.length, range.to + delimiter.length)
    });
    return true;
  };
}

const theme = EditorView.theme({
  '&':{ backgroundColor:'transparent', color:'var(--text)', fontSize:'var(--document-font-size, 17px)' },
  '&.cm-focused':{ outline:'none' },
  '.cm-scroller':{ fontFamily:'system-ui,-apple-system,sans-serif', lineHeight:'1.7', overflow:'visible' },
  '.cm-content':{ padding:'0', minHeight:'50vh', caretColor:'var(--accent)' },
  '.cm-line':{ padding:'0', margin:'0', minHeight:'1.7em' },
  '.cm-h1, .md-h1':{ fontSize:'1.65em', fontWeight:'700', lineHeight:'1.4', minHeight:'1.4em' },
  '.md-h2':{ fontSize:'1.4em', fontWeight:'650', lineHeight:'1.45', minHeight:'1.45em' },
  '.md-h3':{ fontSize:'1.2em', fontWeight:'650', minHeight:'1.5em' },
  '.md-h4, .md-h5, .md-h6':{ fontWeight:'650' },
  '.md-bold':{ fontWeight:'700' }, '.md-italic':{ fontStyle:'italic' }, '.md-strike':{ textDecoration:'line-through' },
  '.md-highlight':{ backgroundColor:'var(--highlight)' },
  '.md-subscript':{ verticalAlign:'sub', fontSize:'.75em' },
  '.md-superscript':{ verticalAlign:'super', fontSize:'.75em' },
  '.md-syntax':{ color:'var(--syntax)', fontWeight:'400', textDecoration:'none' },
  '.md-inline-code':{ fontFamily:'ui-monospace,SFMono-Regular,Consolas,monospace', fontSize:'.9em' },
  '.md-inline-code-background':{ backgroundColor:'var(--panel)', borderRadius:'3px' },
  '.md-code-line':{
    fontFamily:'ui-monospace,SFMono-Regular,Consolas,monospace', fontSize:'.88em', padding:'0 12px',
    // Let the selection layer under the line show through.
    backgroundColor:'color-mix(in srgb, var(--panel) 35%, transparent)'
  },
  '.md-quote':{ borderLeft:'3px solid var(--quote-border)', paddingLeft:'14px', color:'var(--muted)' },
  '.md-link':{ color:'var(--accent)', textDecoration:'underline', textUnderlineOffset:'3px' },
  '.md-private-note':{ color:'var(--subtle)' },
  '.md-image':{ color:'var(--subtle)' }, '.md-bullet':{ color:'var(--subtle)' },
  '.md-diagram':{ minHeight:'1.5em', cursor:'text' },
  '.md-mermaid-image, .md-svg-image':{ display:'block', maxWidth:'100%', height:'auto' },
  '.md-inline-image':{ maxWidth:'100%', height:'auto', verticalAlign:'middle', cursor:'text' },
  '.md-page-break':{ display:'inline-flex', width:'100%', alignItems:'center', gap:'8px', color:'var(--subtle)', fontSize:'12px' },
  '.md-page-break::before, .md-page-break::after':{ content:'""', flex:'1', borderTop:'1px dashed var(--line)' },
  '.md-table-row':{ display:'inline-grid', width:'100%', verticalAlign:'top', cursor:'text' },
  '.md-table-cell':{ minWidth:'0', padding:'4px 10px', borderRight:'1px solid var(--line)', borderBottom:'1px solid var(--line)', whiteSpace:'normal', overflowWrap:'anywhere' },
  '.md-table-cell:first-child':{ borderLeft:'1px solid var(--line)' },
  '.md-table-header .md-table-cell':{ fontWeight:'650', backgroundColor:'var(--panel)', borderTop:'1px solid var(--line)' },
  // CodeMirror paints the selection underneath the editable lines.
  '.cm-line.md-table-source':{ padding:'4px 6px', backgroundColor:'var(--row-highlight)', borderLeft:'1px solid var(--line)', borderRight:'1px solid var(--line)' },
  // The alignment syntax has no rendered row. Its hit area overlays the header seam.
  '.cm-line.md-table-divider':{ position:'relative', height:'0', minHeight:'0', lineHeight:'0', zIndex:'1' },
  '.md-table-divider-widget':{
    position:'absolute', top:'-4px', left:'0', right:'0', height:'8px',
    boxSizing:'border-box', cursor:'text', borderLeft:'1px solid var(--line)', borderRight:'1px solid var(--line)'
  },
  '.md-task':{ accentColor:'var(--accent)', verticalAlign:'middle', margin:'0 4px 0 0' },
  '.md-rule':{ color:'var(--subtle)', borderBottom:'1px solid var(--line)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground':{ backgroundColor:'var(--editor-selection) !important' },
  '.cm-cursor':{ borderLeftColor:'var(--accent)' }
});

function commandClickedLink(event) {
  if (event.button !== 0 || !event.metaKey || !(event.target instanceof Element)) return;
  return event.target.closest('[data-md-link]')?.dataset.mdLink;
}

const optionArrowKeymap = [
  ['ArrowLeft', cursorGroupLeft, selectGroupLeft],
  ['ArrowRight', cursorGroupRight, selectGroupRight],
  ['ArrowUp', cursorLineUp, selectLineUp],
  ['ArrowDown', cursorLineDown, selectLineDown]
].flatMap(([key, move, select]) => [
  ['Alt', move], ['Ctrl-Alt', select], ['Shift-Alt', select]
].map(([modifiers, command]) => ({
  key:`${modifiers}-${key}`,
  run(view) {
    command(view);
    // Consume the shortcut at document boundaries to prevent fallback line moves or copies.
    return true;
  }
})));

function selectedMarkdown(state) {
  return state.selection.ranges.filter(range => !range.empty).map(range => state.sliceDoc(range.from, range.to));
}

function blockGap(doc, position, direction) {
  const adjacent = direction < 0 ? doc.sliceString(Math.max(0, position - 2), position)
    : doc.sliceString(position, position + 2);
  if (!adjacent || (direction < 0 ? adjacent.endsWith('\n\n') : adjacent.startsWith('\n\n'))) return '';
  return (direction < 0 ? adjacent.endsWith('\n') : adjacent.startsWith('\n')) ? '\n' : '\n\n';
}

export function createEditor(parent, source, onChange, openLink, getImageBaseUrl, onSelectionChange, renderCell) {
  const view = new EditorView({
    parent,
    // The supplied ShadowRoot keeps selection and style handling inside the extension.
    root:parent.getRootNode(),
    state:EditorState.create({ doc:source, extensions:[
      markdown({ base:markdownLanguage, extensions:markdownExtensions }), normalizeTaskShorthand, history(), drawSelection(),
      EditorView.lineWrapping,
      // Anchor the Copy button's clearance to the first document line, independent of the viewport.
      EditorView.decorations.of(Decoration.set([Decoration.line({ class:'cm-document-first-line' }).range(0)])),
      diagramPreview, livePreview(getImageBaseUrl, renderCell), extendTableAlignment, repairTableSyntax, theme,
      EditorView.scrollMargins.of(view => ({ bottom:2 * view.defaultLineHeight })),
      Prec.highest(keymap.of([
        { key:'ArrowUp', run:view => enterHiddenLine(view, false) },
        { key:'ArrowDown', run:view => enterHiddenLine(view, true) },
        { key:'Tab', run:view => tableKey(view, 'Tab') },
        { key:'Enter', run:view => tableKey(view, 'Enter') },
        { key:'Delete', run:view => removeEmptyTableColumn(view, false) },
        { key:'Backspace', run:view => removeEmptyTableColumn(view, true) }
      ])),
      syntaxHighlighting(HighlightStyle.define([{ tag:tags.processingInstruction, color:'var(--syntax)' }])),
      EditorView.contentAttributes.of({ 'aria-label':'Markdown live preview', spellcheck:'true' }),
      EditorView.mouseSelectionStyle.of(tableMouseSelection),
      EditorView.domEventHandlers({
        paste(event, view) {
          const { state } = view;
          const range = state.selection.main;
          if (range.empty && isLiteralBlock(syntaxTree(state), state.doc.lineAt(range.from))) return false;
          const clipboard = event.clipboardData;
          const plain = clipboard?.getData('text/plain') ?? '';
          const svg = pastedSvg(clipboard?.getData('image/svg+xml')) ?? pastedSvg(plain);
          const before = blockGap(state.doc, range.from, -1);
          const after = blockGap(state.doc, range.to, 1);
          let block;
          if (svg) {
            const fence = '`'.repeat(Math.max(2, ...Array.from(svg.matchAll(/^ {0,3}(`+)[ \t]*$/gm), match => match[1].length)) + 1);
            block = `${fence}svg\n${svg}\n${fence}${after.startsWith('\n') ? '' : '\n'}`;
          } else {
            const rows = delimitedRows(plain);
            if (!rows) return false;
            const [header, ...body] = rows;
            const escape = cell => cell.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;')
              .replace(/[\\|`*_[\]~]/g, '\\$&').replace(/\n/g, '<br>');
            block = [header, header.map(() => '---'), ...body].map(row => formatTableRow(row.map(escape))).join('\n');
          }
          const insert = Text.of((before + block + after).split('\n'));
          event.preventDefault();
          view.dispatch({
            changes:{ from:range.from, to:range.to, insert },
            selection:{ anchor:range.from + insert.length },
            userEvent:'input.paste', scrollIntoView:true
          });
          return true;
        },
        mousedown(event) {
          if (!commandClickedLink(event)) return false;
          // Keep the caret from moving and replacing the label before the click.
          event.preventDefault();
          return true;
        },
        click(event) {
          const link = commandClickedLink(event);
          if (!link) return false;
          event.preventDefault();
          openLink(link);
          return true;
        }
      }),
      keymap.of([
        { key:'Mod-b', run:toggleInline('**', 'StrongEmphasis') },
        { key:'Mod-i', run:toggleInline('*', 'Emphasis') },
        ...optionArrowKeymap,
        ...historyKeymap, ...defaultKeymap, indentWithTab
      ]),
      EditorState.lineSeparator.of(source.includes('\r\n') ? '\r\n' : '\n'),
      EditorView.updateListener.of(update => {
        if (update.docChanged) onChange(update.state.sliceDoc());
        if (update.docChanged || !update.state.selection.eq(update.startState.selection)) {
          onSelectionChange(selectedMarkdown(update.state));
        }
      })
    ] })
  });
  return {
    destroy:() => view.destroy(),
    focus:() => view.focus(),
    blur:() => view.contentDOM.blur(),
    requestMeasure:() => view.requestMeasure(),
    refreshImages:() => view.dispatch({}),
    setTaskChecked:(from, checked) => {
      view.dispatch({ changes:{ from:from + 1, to:from + 2, insert:checked ? 'x' : ' ' } });
    },
    selectedMarkdown:() => selectedMarkdown(view.state)
  };
}
