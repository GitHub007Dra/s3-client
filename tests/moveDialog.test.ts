import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { store } from '../src/renderer/store';
import MoveDialog from '../src/components/MoveDialog';
import { moveDestination } from '../src/shared/move';
import type { FileItem } from '../src/shared/types';

test('移动文件和文件夹到桶根目录时保留名称、特殊字符与目录标记', () => {
  const name = " 归档 #+%2F?&'🪴 ";
  assert.equal(moveDestination('source/' + name, ''), name);
  assert.equal(moveDestination('source/' + name + '/', ''), name + '/');
  assert.equal(moveDestination(name, 'target//2026/'), 'target//2026/' + name);
});

test('原目录、文件夹自身和任意子目录均不可作为目标，相似前缀仍然允许', () => {
  assert.throws(() => moveDestination('notes.txt', ''), /其他目录/);
  assert.throws(() => moveDestination('a/b/', 'a/'), /其他目录/);
  assert.throws(() => moveDestination('a/b/', 'a/b/'), /自身/);
  assert.throws(() => moveDestination('a/b/', 'a/b/c/d/'), /子目录/);
  assert.equal(moveDestination('a/b/', 'a/b-1/'), 'a/b-1/b/');
});

test('拒绝无名称的源项目和非法目录，保留字面量百分号转义', () => {
  for (const source of ['', '/', 'source//']) {
    assert.throws(() => moveDestination(source, 'target/'), /未命名/);
  }
  assert.throws(() => moveDestination('notes', 'target'), /有效的目标目录/);
  assert.throws(() => moveDestination('notes', 'target/../'), /无法安全移动/);
  assert.throws(() => moveDestination('a/./notes', 'target/'), /无法安全移动/);
  assert.equal(moveDestination('%2E%2E', 'target/'), 'target/%2E%2E');
});

test('移动路径按 UTF-8 字节限制，允许正好 1024 字节', () => {
  const prefix = '目'.repeat(340) + '/';
  assert.equal(moveDestination('文', prefix), prefix + '文');
  assert.throws(() => moveDestination('文a', prefix), /1024/);
});

function renderDialog(items: FileItem[], progress: ComponentProps<typeof MoveDialog>['progress'] = null) {
  const unexpected = () => assert.fail('渲染期间不可修改源或目标');
  const dialog = createElement(MoveDialog, {
    items, connectionId: 'test',
    bucket: { id: 'bucket', name: 'bucket', region: '', creationDate: new Date() },
    onClose: unexpected, onConfirm: unexpected, progress,
  });
  return renderToStaticMarkup(createElement(Provider, { store, children: dialog }));
}

test('选择器初始展示来源和父目录，保留连续斜杠，转义对象名，禁用原地移动', () => {
  const html = renderDialog([{ name: 'A<B', path: 'work//A<B/', isFolder: true }]);
  assert.match(html, /<dialog[^>]+aria-labelledby="move-title"/);
  assert.match(html, /移动文件夹/);
  assert.match(html, /<dd>bucket\/work\/\/A&lt;B\/<\/dd>/);
  assert.match(html, /<dd>bucket\/work\/\/<\/dd>/);
  assert.doesNotMatch(html, /class="move-(root|up)"[^>]*disabled/);
  assert.match(html, /move-confirm"[^>]*disabled/);
});

test('位于根目录时不能继续向上，确认按钮需等待有效目标', () => {
  const html = renderDialog([{ name: 'a.txt', path: 'a.txt', isFolder: false }]);
  assert.match(html, /移动文件<\/h2>/);
  assert.match(html, /class="move-root"[^>]*disabled/);
  assert.match(html, /class="move-up"[^>]*disabled/);
  assert.match(html, /move-confirm"[^>]*disabled/);
});

const mixedItems = [
  { name: 'A<B', path: 'work//A<B/', isFolder: true },
  { name: 'a.txt', path: 'work//a.txt', isFolder: false },
];

test('混选移动显示各类型数量、名称及共同来源目录，禁用原地移动', () => {
  const html = renderDialog(mixedItems);
  assert.match(html, /移动 2 项/);
  assert.match(html, /1 个文件夹、1 个文件/);
  assert.match(html, /A&lt;B、a\.txt/);
  assert.match(html, /<dt>来源<\/dt><dd>bucket\/work\/\/<\/dd>/);
  assert.match(html, /请选择其他目录/);
  assert.match(html, /move-confirm"[^>]*disabled/);
});

test('移动中显示已处理数和当前项目，禁用关闭、取消、切换目录与重复提交', () => {
  const html = renderDialog(mixedItems, { completed: 1, total: 2, name: 'a.txt' });
  assert.match(html, /已处理 1 \/ 2 项/);
  assert.match(html, /<span title="a\.txt">a\.txt<\/span>/);
  assert.match(html, /<progress[^>]*max="2"[^>]*value="1"/);
  for (const control of ['modal-close-btn', 'move-cancel', 'move-root', 'move-up', 'move-confirm']) {
    assert.match(html, new RegExp(control + '"[^>]*disabled'));
  }
});
