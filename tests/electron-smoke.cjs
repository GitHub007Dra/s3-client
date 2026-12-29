// Run against the built app in an isolated Electron profile and a loopback-only S3 stub.
const electron = require('electron');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');

// Remove the profile after Chromium has finished flushing its session files.
if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), 's3-smoke-'));
  try {
    const result = require('node:child_process').spawnSync(electron, [__filename, dir], {
      stdio: 'inherit', env: { ...process.env, VITE_DEV_SERVER_URL: '' }, timeout: 60000,
    });
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return;
}
const { app, safeStorage } = electron;
const profile = process.argv[2];
app.setPath('userData', profile);
app.setPath('sessionData', profile);
Object.defineProperty(safeStorage, 'isEncryptionAvailable', { value: () => false });
// Exercise the native save flow without displaying a real dialog, opening a
// desktop app or querying any of the user's existing files.
const savedFile = join(realpathSync(profile), '另存为.txt');
const downloadFolder = mkdtempSync(join(realpathSync(profile), 'downloads-'));
const pickers = [];
const conflicts = [];
let saveDialogs = 0;
let cancelPicker = true;
let conflictChoice = '跳过';
const localActions = [];
Object.defineProperties(electron.dialog, {
  showSaveDialog: { value: async () => {
    saveDialogs++;
    return { canceled: false, filePath: savedFile };
  } },
  showOpenDialog: { value: async (_owner, options) => {
    pickers.push(options);
    return { canceled: cancelPicker, filePaths: cancelPicker ? [] : [downloadFolder] };
  } },
  showMessageBox: { value: async (_owner, options) => {
    conflicts.push(options);
    return { response: options.buttons.indexOf(conflictChoice), checkboxChecked: true };
  } },
});
Object.defineProperties(electron.shell, {
  openPath: { value: async path => {
    localActions.push(['open', path]);
    return '';
  } },
  showItemInFolder: { value: path => { localActions.push(['reveal', path]); } },
});
const file = join(profile, 'sample.txt');
writeFileSync(file, 'upload smoke');
const objects = new Map([
  ['demo.txt', 'abcde'],
  ['archive/', ''],
  ['projects/demo.txt', 'first'],
  ['projects/day 2/中文 #.txt', 'nested'],
]);
const mutations = [];
// Moving always requires a conditional delete. Only allow explicit user
// deletes during the final, confirmed delete scenario.
let allowDelete = false;
let deleteRequests = 0;
const modified = '2025-01-01T00:00:00.000Z';
const etag = key => '"' + createHash('md5').update(objects.get(key)).digest('hex') + '"';
const sampleDownload = Promise.withResolvers();
const folderDownloads = Promise.withResolvers();
const folderRequests = [];
const dropUploads = Promise.withResolvers();
const droppedKeys = [];

function listObjects(params) {
  const prefix = params.get('prefix') ?? '';
  const folders = new Set();
  const entries = [];
  for (const [key, data] of objects) {
    if (!key.startsWith(prefix)) continue;
    const slash = key.indexOf('/', prefix.length);
    if (params.get('delimiter') === '/' && slash >= 0) {
      folders.add(key.slice(0, slash + 1));
    } else {
      entries.push(`<Contents><Key>${key}</Key><Size>${Buffer.byteLength(data)}</Size><ETag>${etag(key)}</ETag><LastModified>${modified}</LastModified></Contents>`);
    }
  }
  for (const path of folders) entries.push(`<CommonPrefixes><Prefix>${path}</Prefix></CommonPrefixes>`);
  return `<ListBucketResult><IsTruncated>false</IsTruncated>${entries.join('')}</ListBucketResult>`;
}

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  const key = decodeURIComponent(pathname.replace(/^\/sample\/?/, ''));
  if (req.method === 'DELETE' || searchParams.has('delete')) deleteRequests++;
  const error = (status, code) => {
    res.writeHead(status);
    res.end(`<Error><Code>${code}</Code></Error>`);
  };
  if (pathname === '/') {
    res.end('<ListAllMyBucketsResult><Buckets><Bucket><Name>sample</Name></Bucket></Buckets></ListAllMyBucketsResult>');
  } else if (!key && req.method === 'GET') {
    res.end(listObjects(searchParams));
  } else if (!key && req.method === 'POST' && searchParams.has('delete') && allowDelete) {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const xml = Buffer.concat(body);
    if (!req.headers['content-md5']) return error(400, 'MissingArgument');
    if (req.headers['content-md5'] !== createHash('md5').update(xml).digest('base64')) return error(400, 'BadDigest');
    // Fixture keys contain no XML metacharacters.
    const keys = [...xml.toString().matchAll(/<Key>([^<]+)<\/Key>/g)].map(match => match[1]);
    if (!keys.length || keys.some(k => !objects.has(k))) return error(400, 'InvalidRequest');
    for (const k of keys) {
      mutations.push(['batch-delete', k]);
      objects.delete(k);
    }
    res.end('<DeleteResult/>');
  } else if (req.method === 'PUT' && req.headers['x-amz-copy-source']) {
    const source = decodeURIComponent(req.headers['x-amz-copy-source']).replace(/^\/?sample\//, '');
    if (!objects.has(source)) return error(404, 'NoSuchKey');
    if (req.headers['x-amz-copy-source-if-match'] !== etag(source) ||
        req.headers['if-none-match'] !== '*' || objects.has(key)) return error(412, 'PreconditionFailed');
    mutations.push(['copy', source, key]);
    objects.set(key, objects.get(source));
    res.end(`<CopyObjectResult><ETag>${etag(key)}</ETag><LastModified>${modified}</LastModified></CopyObjectResult>`);
  } else if (req.method === 'PUT') {
    const body = [];
    for await (const data of req) body.push(data);
    if (key !== 'sample.txt') {
      droppedKeys.push(key);
      await dropUploads.promise;
    }
    objects.set(key, Buffer.concat(body).toString());
    res.setHeader('ETag', etag(key));
    res.end();
  } else if (!objects.has(key)) {
    return error(404, 'NoSuchKey');
  } else if (req.method === 'HEAD') {
    if (req.headers['if-match'] && req.headers['if-match'] !== etag(key)) return error(412, 'PreconditionFailed');
    res.setHeader('ETag', etag(key));
    res.setHeader('Last-Modified', new Date(modified).toUTCString());
    res.setHeader('Content-Length', Buffer.byteLength(objects.get(key)));
    res.end();
  } else if (req.method === 'DELETE') {
    if (!allowDelete && req.headers['if-match'] !== etag(key)) return error(412, 'PreconditionFailed');
    mutations.push(['delete', key]);
    objects.delete(key);
    res.writeHead(204);
    res.end();
  } else if (req.method === 'GET' && req.headers.range) {
    if (req.headers['if-match'] && req.headers['if-match'] !== etag(key)) return error(412, 'PreconditionFailed');
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const body = Buffer.from(objects.get(key));
    if (!range || +range[1] > +range[2] || +range[2] >= body.length) return error(416, 'InvalidRange');
    const chunk = body.subarray(+range[1], +range[2] + 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${range[1]}-${range[2]}/${body.length}`,
      'Content-Length': chunk.length, ETag: etag(key),
    });
    if (key.startsWith('bundle/')) {
      folderRequests.push(key);
      await folderDownloads.promise;
      res.end(chunk);
    } else if (key === 'sample.txt') {
      // Hold the second half until the renderer reports progress within this range.
      const half = chunk.length / 2;
      res.write(chunk.subarray(0, half));
      await sampleDownload.promise;
      res.end(chunk.subarray(half));
    } else {
      res.end(chunk);
    }
  } else {
    error(405, 'MethodNotAllowed');
  }
});

async function smoke(win) {
  win.hide();
  const page = win.webContents;
  // Menus are positioned on animation frames, even in this hidden test window.
  page.setBackgroundThrottling(false);
  const js = source => page.executeJavaScript(source);
  await once(page, 'did-finish-load');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const poll = async (read, description) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const context = await js("Array.from(document.querySelectorAll('dialog[open], .batch-result, .file-toolbar, .file-actions-menu, .panel-count, .transfer-panel-footer'), e => e.innerText)");
    throw new Error(`Timed out waiting for ${description}. ${context.join(' ')}`);
  };
  const waitUntil = condition => poll(() => js(`Boolean(${condition})`), condition);
  const waitFor = selector => waitUntil(`document.querySelector(${JSON.stringify(selector)})`);
  const row = name => `Array.from(document.querySelectorAll('.file-row')).find(row => row.querySelector('.file-name').textContent === ${JSON.stringify(name)})`;
  // Exercise actual hit testing, pointer events and Shift, including on menus
  // rendered outside the table. A DOM click alone would pass for hidden controls.
  const click = async (selector, name, shift = false) => {
    const scope = name ? row(name) : 'document';
    const target = `${scope}?.querySelector(${JSON.stringify(selector)})`;
    const point = await poll(() => js(`(() => {
      const node = ${target};
      if (!node || node.disabled) return null;
      node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const { left, top, width, height } = node.getBoundingClientRect();
      const x = left + width / 2, y = top + height / 2;
      return node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`), `clickable ${target}`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, ...point, button: 'left', clickCount: 1, modifiers: shift ? 8 : 0,
      });
    }
  };
  const escape = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await page.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27,
      });
    }
  };
  const selected = (visible, total = visible) => waitUntil(`
    document.querySelectorAll('.row-select:checked').length === ${visible} &&
    Boolean(document.querySelector('.file-toolbar.batch-toolbar')) === ${total > 0} &&
    (!${total} || document.querySelector('.batch-count')?.textContent.includes(' ${total} 项'))`);
  const menuAction = async (name, title) => {
    await click('.row-more', name);
    await waitFor('.file-actions-menu');
    const actions = await js("Array.from(document.querySelectorAll('.file-actions-menu [title]'), node => node.title)");
    assert.ok(actions.includes('移动') && actions.includes('删除'));
    assert.ok(actions.includes('下载到'));
    assert.equal(actions.includes('分享'), name.endsWith('.txt'));
    assert.equal(actions.includes('下载'), name.endsWith('.txt'));
    await click(`.file-actions-menu [title="${title}"]`);
  };
  const moveFolder = path => `.move-folder[data-path="${path}"]`;
  const moveToArchive = async name => {
    await menuAction(name, '移动');
    await waitFor(moveFolder('archive/'));
    assert.ok(await js("document.querySelector('.move-confirm').disabled"));
    if (name === 'projects') {
      assert.ok(await js(`document.querySelector('${moveFolder('projects/')}').disabled`));
    }
    await click(moveFolder('archive/'));
    await click('.move-confirm');
    await waitUntil(`document.querySelector('.batch-result') && ${row('archive')} && !${row(name)}`);
  };
  await waitFor('.app-container');
  assert.equal(await js('document.title'), 'S3client');
  assert.equal(await js("document.querySelector('h1.app-title')?.textContent"), 'S3client');
  if (process.platform === 'darwin') {
    const appMenu = electron.Menu.getApplicationMenu().items[0];
    assert.equal(appMenu.label, 'S3client');
    for (const role of ['about', 'hide', 'quit']) {
      assert.match(appMenu.submenu.items.find(item => item.role === role).label, /S3client/);
    }
  }
  assert.equal(await js("typeof window.require"), 'undefined');
  assert.ok(await js("document.querySelector('[role=alert]')?.textContent.includes('仅在本次会话')"));
  assert.ok(await js("Math.abs(document.querySelector('.app-container').getBoundingClientRect().bottom - innerHeight) < 1"));
  const config = { id: 'smoke', name: 'smoke', region: 'us-east-1', endpoint, accessKeyId: 'test', secretAccessKey: 'test' };
  await js(`window.desktopS3.connect(${JSON.stringify(config)})`);
  assert.equal(await js("desktopS3.listBuckets('smoke').then(items => items[0].name)"), 'sample');
  assert.equal(await js("desktopS3.listObjects('smoke','sample','','/').then(items => items[0].key)"), 'demo.txt');
  const response = await js("desktopS3.readChunk('get','smoke','sample','demo.txt','bytes=1-3').then(result => Array.from(result.bytes))");
  assert.deepEqual(response, [98, 99, 100]);
  await js("document.querySelector('.sidebar-add-btn').click()");
  await waitFor('.connection-form input');
  await js(`{
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const inputs = document.querySelectorAll('.connection-form input');
    ['demo', ${JSON.stringify(endpoint)}, 'test', 'test'].forEach((value, index) => {
      setter.call(inputs[index], value);
      inputs[index].dispatchEvent(new Event('input', { bubbles: true }));
    });
    document.querySelector('.connection-form .btn-primary').click();
  }`);
  await waitFor('.buckets-list li');
  await js("document.querySelector('.buckets-list li').click()");
  await waitFor('.file-row');
  assert.ok(await js(`Boolean(${row('demo.txt')})`));
  await js("document.querySelector('.buckets-list li').click()");
  await waitFor('.file-row');
  win.setContentSize(800, 600);
  await waitUntil('innerWidth === 800 && innerHeight === 600');
  page.debugger.attach();

  // The table header, range selection and toolbar all refer to the same set.
  await click('.row-select', 'archive');
  await selected(1);
  assert.ok(await js("document.querySelector('.page-select').indeterminate"));
  assert.equal(await js("document.querySelectorAll('.row-more, .file-toolbar [title=上传文件]').length"), 0);
  await click('.row-select', 'demo.txt', true);
  await selected(3);
  assert.ok(await js("document.querySelector('.page-select').checked"));
  await click('.page-select');
  await selected(0);
  await click('.page-select');
  await selected(3);
  await escape();
  await selected(0);
  await click('.row-select', 'projects');
  await selected(1);
  await click('.file-name', 'projects');
  await waitUntil(row('day 2'));
  await selected(0);
  await click('button[title=返回上级]');
  await waitUntil(row('archive'));

  // A collision must leave both objects intact, with the failed row selected.
  await menuAction('demo.txt', '移动');
  await click(moveFolder('projects/'));
  await click('.move-confirm');
  await waitFor('.batch-result');
  await waitUntil(row('demo.txt'));
  await selected(1);
  assert.match(await js("document.querySelector('.batch-result').textContent"), /同名/);
  assert.ok(await js(`${row('demo.txt')}.querySelector('.row-select').checked`));
  assert.deepEqual(mutations, []);
  await click('.batch-result-close');
  await click('.batch-clear');
  await selected(0);

  await moveToArchive('demo.txt');
  await moveToArchive('projects');
  assert.deepEqual(mutations.map(([operation]) => operation), ['copy', 'delete', 'copy', 'copy', 'delete', 'delete']);
  assert.deepEqual(objects, new Map([
    ['archive/', ''],
    ['archive/demo.txt', 'abcde'],
    ['archive/projects/demo.txt', 'first'],
    ['archive/projects/day 2/中文 #.txt', 'nested'],
  ]));
  await click('.batch-result-open');
  await waitUntil(`${row('projects')} && ${row('demo.txt')}`);

  // Move both rows back to the bucket root. The source folder is not a target.
  await click('.row-select', 'projects');
  await click('.batch-page');
  await selected(2);
  await click('.batch-move');
  await waitFor(moveFolder('archive/projects/'));
  assert.ok(await js(`document.querySelector('${moveFolder('archive/projects/')}').disabled`));
  await click('.move-up');
  await waitFor(moveFolder('archive/'));
  await click('.move-confirm');
  await waitFor('.file-empty');
  await selected(0);
  await click('.batch-result-open');
  await waitUntil(`${row('archive')} && ${row('projects')} && ${row('demo.txt')}`);
  assert.deepEqual(objects, new Map([
    ['archive/', ''],
    ['demo.txt', 'abcde'],
    ['projects/demo.txt', 'first'],
    ['projects/day 2/中文 #.txt', 'nested'],
  ]));

  // Canceling either delete dialog must not send a single delete request.
  const before = mutations.length;
  const requestsBeforeCancel = deleteRequests;
  await menuAction('projects', '删除');
  await click('.delete-cancel');
  await waitUntil("!document.querySelector('.delete-dialog[open]')");
  await click('.row-select', 'projects');
  await click('.row-select', 'demo.txt');
  await selected(2);
  await click('.batch-delete');
  await waitFor('.delete-dialog[open]');
  assert.match(await js("document.querySelector('.delete-dialog').textContent"), /文件夹/);
  await escape();
  await waitUntil("!document.querySelector('.delete-dialog[open]')");
  await selected(2);
  assert.equal(mutations.length, before);
  assert.equal(deleteRequests, requestsBeforeCancel);
  await click('.batch-delete');
  await waitFor('.delete-dialog[open]');
  allowDelete = true;
  await click('.delete-confirm');
  await waitUntil(`document.querySelector('.batch-result') && ${row('archive')} && !${row('demo.txt')} && !${row('projects')}`);
  allowDelete = false;
  await selected(0);
  assert.deepEqual(objects, new Map([['archive/', '']]));
  assert.deepEqual(mutations.slice(before).sort(), [
    ['batch-delete', 'projects/day 2/中文 #.txt'],
    ['batch-delete', 'projects/demo.txt'],
    ['delete', 'demo.txt'],
  ]);
  await click('.batch-result-close');

  // Header selection affects this page only. The toolbar keeps the overall
  // count, and the delete confirmation must include selected off-page rows.
  for (let i = 0; i <= 200; i++) objects.set(`archive/${String(i).padStart(3, '0')}.txt`, 'fixture');
  await click('.file-name', 'archive');
  await waitUntil(row('000.txt'));
  await click('.page-select');
  await selected(200);
  await click('.file-statusbar nav button:last-child');
  await waitUntil(row('200.txt'));
  await selected(0, 200);
  await click('.batch-page');
  await selected(1, 201);
  await click('.file-statusbar nav button:first-child');
  await selected(200, 201);
  await click('.page-select');
  await selected(0, 1);
  await click('.batch-delete');
  await waitFor('.delete-dialog[open]');
  assert.deepEqual(await js("Array.from(document.querySelectorAll('.delete-dialog li bdi'), item => item.textContent)"), ['200.txt']);
  await click('.delete-cancel');
  await click('.batch-clear');
  await selected(0);
  await click('button[title=返回上级]');
  await waitUntil(row('archive'));

  const { root } = await page.debugger.sendCommand('DOM.getDocument');
  const { nodeId } = await page.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '.file-toolbar input[type=file]' });
  await page.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] });
  for (let attempt = 0; attempt < 100 && !objects.has('sample.txt'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(objects.get('sample.txt'), 'upload smoke');
  // The floating transfer indicator must not cover the pager at minimum width.
  await waitFor('.transfer-floating-indicator');
  await waitUntil(row('sample.txt'));
  await click('.file-name', 'archive');
  await waitUntil(row('000.txt'));
  await click('.file-statusbar nav button:last-child');
  await waitUntil(row('200.txt'));

  // Download the uploaded object under a different local name. Only completed
  // downloads have open/reveal actions; completing a download never opens it.
  await click('button[title=返回上级]');
  await waitUntil(row('sample.txt'));
  await menuAction('sample.txt', '下载');
  await click('.transfer-floating-indicator');
  try {
    const halfway = await poll(async () => {
      const status = await js(`(() => {
        const item = document.querySelector('.transfer-item.downloading');
        const text = selector => item?.querySelector(selector)?.textContent.trim();
        return {
          progress: text('.progress-percent'), size: text('.meta-size'),
          speed: text('.meta-speed'), remaining: text('.meta-time'),
        };
      })()`);
      return status.progress === '50%' && status.speed && status.remaining && status.remaining !== '0s' && status;
    }, 'sample.txt download progress, speed and ETA at 50%');
    assert.equal(halfway.size, '6 B / 12 B');
    assert.match(halfway.speed, /^[1-9]\d*(?:\.\d+)? B\/s$/);
    assert.match(halfway.remaining, /^[1-9]\d*s$/);
    assert.equal(await js("document.querySelectorAll('.transfer-open, .transfer-reveal').length"), 0);
  } finally {
    sampleDownload.resolve();
  }
  await waitFor('.transfer-item.completed .transfer-open');
  await waitUntil(`document.querySelector('.transfer-panel').getAnimations({ subtree: true })
    .every(animation => animation.playState !== 'running' || animation.effect.getTiming().iterations === Infinity)`);
  assert.equal(await js("document.querySelectorAll('.transfer-item.completed').length"), 2);
  assert.equal(await js("document.querySelectorAll('.transfer-open').length"), 1);
  assert.equal(await js("document.querySelector('.transfer-open .transfer-item-filename').textContent"), '另存为.txt');
  assert.equal(await js("document.querySelectorAll('.transfer-reveal').length"), 1);
  assert.equal(readFileSync(savedFile, 'utf8'), 'upload smoke');
  assert.deepEqual(localActions, []);
  await click('.transfer-open .transfer-item-filename');
  await poll(() => localActions.length === 1, 'open downloaded file');
  await click('.transfer-reveal');
  await poll(() => localActions.length === 2, 'show download in folder');
  assert.deepEqual(localActions, [['open', savedFile], ['reveal', savedFile]]);
  const movedFile = savedFile + '.moved';
  renameSync(savedFile, movedFile);
  await click('.transfer-open:enabled .transfer-item-icon');
  await waitFor('.transfer-item-error[role=alert]');
  assert.match(await js("document.querySelector('.transfer-item-error').textContent"), /已移动/);
  assert.equal(localActions.length, 2);
  renameSync(movedFile, savedFile);
  await click('.transfer-item:has(.transfer-open) .action-btn.remove');
  await waitUntil("!document.querySelector('.transfer-open') && document.querySelectorAll('.transfer-item.completed').length === 1");
  assert.equal(localActions.length, 2);
  assert.equal(readFileSync(savedFile, 'utf8'), 'upload smoke');

  // Use Chromium-backed files so the actual preload and main process can read
  // them. Only the two directory entries and the drop event are simulated.
  await click('.panel-action-btn.clear');
  await waitUntil("!document.querySelector('.transfer-panel')");
  const folders = ['drop-a', 'drop-b'];
  const expectedUploads = new Map();
  const contents = new Map();
  const files = [];
  for (const folder of folders) {
    mkdirSync(join(profile, folder));
    for (let i = 0; i < 15; i++) {
      const name = `${folder}-${i}.txt`;
      const key = `${folder}/${name}`;
      const path = join(profile, folder, name);
      // A delayed HTTP response should still let both active uploads show a speed.
      const body = files.length < 2 ? key.padEnd((files.length + 1) * 512 * 1024, '.') : key;
      contents.set(key, body);
      writeFileSync(path, body);
      files.push(path);
      expectedUploads.set(name, key);
    }
  }
  await js(`{
    const input = document.createElement('input');
    input.id = 'drop-files';
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    document.body.append(input);
  }`);
  const dropInput = await page.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#drop-files' });
  await page.debugger.sendCommand('DOM.setFileInputFiles', { nodeId: dropInput.nodeId, files });
  await js(`{
    const input = document.querySelector('#drop-files');
    const files = Array.from(input.files);
    const items = ${JSON.stringify(folders)}.map(name => ({
      kind: 'file',
      webkitGetAsEntry: () => ({
        name, isDirectory: true, isFile: false,
        createReader() {
          const entries = files.filter(file => file.name.startsWith(name + '-')).map(file => ({
            name: file.name, isFile: true, isDirectory: false, file: resolve => resolve(file),
          }));
          return { readEntries: resolve => resolve(entries.splice(0, 10)) };
        },
      }),
    }));
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { items, files: [], types: ['Files'] } });
    document.querySelector('.file-browser').dispatchEvent(event);
    input.remove();
  }`);
  try {
    await poll(() => droppedKeys.length >= 2, 'first two directory uploads');
    await waitFor('.transfer-floating-indicator, .transfer-panel');
    if (await js("Boolean(document.querySelector('.transfer-floating-indicator'))")) {
      await click('.transfer-floating-indicator');
    }
    await waitUntil(`document.querySelector('.panel-count')?.textContent === '30' &&
      document.querySelectorAll('.transfer-item.uploading').length === 2 &&
      document.querySelectorAll('.transfer-item.waiting').length === 28 &&
      document.querySelector('.transfer-panel-footer')?.textContent.includes('28 等待中')`);
    await waitUntil(`document.querySelector('.transfer-item.waiting').getAnimations()
      .every(animation => animation.playState !== 'running')`);
    await waitUntil(`document.querySelectorAll('.transfer-item.uploading .meta-speed').length === 2 &&
      document.querySelectorAll('.transfer-item.uploading .meta-time').length === 2`);
    assert.equal(await js("document.querySelectorAll('.transfer-item.waiting :is(.meta-speed,.meta-time)').length"), 0);
    const displayed = await js(`Array.from(document.querySelectorAll(
      '.transfer-item.waiting .upload-name, .transfer-item.uploading .upload-name'
    ), name => name.title)`);
    assert.deepEqual(displayed.sort(), [...expectedUploads.values()].sort());
    const cancelled = await js("document.querySelector('.transfer-item.waiting .transfer-item-filename').textContent.trim()");
    assert.ok(expectedUploads.delete(cancelled), `Unexpected waiting file: ${cancelled}`);
    await click('.transfer-item.waiting button.cancel');
    await waitUntil(`document.querySelectorAll('.transfer-item.waiting').length === 27 &&
      document.querySelector('.transfer-panel-footer')?.textContent.includes('27 等待中')`);
    assert.equal(droppedKeys.length, 2);
  } finally {
    dropUploads.resolve();
  }
  await waitUntil(`!document.querySelector('.transfer-item.waiting, .transfer-item.uploading') &&
    document.querySelectorAll('.transfer-item.completed').length === 29`);
  assert.deepEqual([...droppedKeys].sort(), [...expectedUploads.values()].sort());
  for (const key of expectedUploads.values()) assert.equal(objects.get(key), contents.get(key));
  await waitUntil(`${row('drop-a')} && ${row('drop-b')}`);

  // Start in a non-root prefix. The selected siblings and their descendants
  // must be rooted at the one chosen folder, without the parent "bundle/".
  const clearCompleted = async () => {
    await click('.panel-action-btn.clear');
    await waitUntil("!document.querySelector('.transfer-panel, .transfer-floating-indicator')");
  };
  const showTransfers = async () => {
    await waitFor('.transfer-floating-indicator, .transfer-panel');
    if (await js("Boolean(document.querySelector('.transfer-floating-indicator'))")) {
      await click('.transfer-floating-indicator');
    }
    await waitFor('.transfer-panel');
    await waitUntil(`document.querySelector('.transfer-panel').getAnimations()
      .every(animation => animation.playState !== 'running')`);
  };
  await clearCompleted();
  const downloadFiles = new Map([
    ['report.txt', 'root file'],
    ['left/report.txt', 'left file'],
    ['left/day 2/中文 #.txt', 'nested file'],
    ['right/report.txt', 'right file'],
    ['right/zero.txt', ''],
  ]);
  for (const [key, value] of downloadFiles) objects.set('bundle/' + key, value);
  objects.set('bundle/right/empty/', '');
  await click('button[title=刷新]');
  await waitUntil(row('bundle'));
  await click('.file-name', 'bundle');
  await waitUntil(`${row('report.txt')} && ${row('left')} && ${row('right')}`);
  await click('.page-select');
  await selected(3);
  await click('.batch-download');
  await poll(() => pickers.length === 1, 'cancel directory picker');
  await selected(3);
  assert.deepEqual(readdirSync(downloadFolder), []);
  assert.equal(folderRequests.length, 0);
  cancelPicker = false;
  await click('.batch-download');
  await selected(0);
  await showTransfers();
  try {
    await poll(() => folderRequests.length >= 2, 'first two directory downloads');
    await waitUntil(`document.querySelectorAll('.transfer-item.downloading').length === 2 &&
      document.querySelectorAll('.transfer-item.pending').length > 0`);
    assert.equal(folderRequests.length, 2);
  } finally {
    folderDownloads.resolve();
  }
  await waitUntil(`document.querySelectorAll('.transfer-item.completed .transfer-open').length === ${downloadFiles.size}`);
  assert.equal(pickers.length, 2);
  assert.equal(conflicts.length, 0);
  assert.deepEqual(readdirSync(downloadFolder).sort(), ['left', 'report.txt', 'right']);
  assert.deepEqual(readdirSync(join(downloadFolder, 'right/empty')), []);
  for (const [key, value] of downloadFiles) assert.equal(readFileSync(join(downloadFolder, key), 'utf8'), value);
  await clearCompleted();

  // Re-download one folder via its row. Both collisions share a single choice.
  conflictChoice = '自动重命名';
  objects.set('bundle/left/report.txt', 'new contents');
  await menuAction('left', '下载到');
  await showTransfers();
  await waitUntil("document.querySelectorAll('.transfer-item.completed .transfer-open').length === 2");
  assert.equal(pickers.length, 3);
  assert.equal(conflicts.length, 1);
  assert.ok(conflicts[0].checkboxLabel);
  assert.equal(readFileSync(join(downloadFolder, 'left/report.txt'), 'utf8'), 'left file');
  assert.equal(readFileSync(join(downloadFolder, 'left/report (1).txt'), 'utf8'), 'new contents');
  assert.equal(readFileSync(join(downloadFolder, 'left/day 2/中文 # (1).txt'), 'utf8'), 'nested file');
  await clearCompleted();

  conflictChoice = '覆盖';
  objects.set('bundle/report.txt', 'replacement');
  await menuAction('report.txt', '下载到');
  await showTransfers();
  await waitFor('.transfer-item.completed .transfer-open');
  assert.equal(readFileSync(join(downloadFolder, 'report.txt'), 'utf8'), 'replacement');
  assert.equal(conflicts.length, 2);
  await clearCompleted();

  // A new batch needs a new decision. Skipping must preserve the existing
  // file and must not download its contents or offer it as a completed task.
  conflictChoice = '跳过';
  writeFileSync(join(downloadFolder, 'report.txt'), 'local only');
  const previousReads = folderRequests.length;
  await menuAction('report.txt', '下载到');
  await showTransfers();
  await waitFor('.transfer-item.skipped');
  assert.equal(pickers.length, 5);
  assert.ok(pickers.every(picker => picker.properties.includes('openDirectory')));
  assert.equal(conflicts.length, 3);
  assert.equal(conflicts[2].buttons[conflicts[2].defaultId ?? 0], '跳过');
  assert.equal(folderRequests.length, previousReads);
  assert.equal(readFileSync(join(downloadFolder, 'report.txt'), 'utf8'), 'local only');
  assert.equal(await js("document.querySelectorAll('.transfer-open, .transfer-reveal').length"), 0);
  assert.equal(saveDialogs, 1);
  assert.equal(localActions.length, 2);
  page.debugger.detach();
  await js("desktopS3.disconnect('smoke')");
  console.log('Electron smoke passed: startup, sandbox, warning layout, S3 IPC, Range, connection form, browser, selection, menu actions, batch moves and deletes, upload, download progress, manual open/reveal, queued directory drops, recursive downloads and conflicts.');
}

function finish(error) {
  if (error) console.error(error);
  server.close();
  app.exit(error ? 1 : 0);
}

setTimeout(() => finish(new Error('Smoke test timed out')), 45000).unref();
app.once('browser-window-created', (_event, win) => { smoke(win).then(() => finish(), finish); });
require('../dist/main/index.js');
