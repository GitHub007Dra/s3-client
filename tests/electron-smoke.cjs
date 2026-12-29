// Run against the built app in an isolated Electron profile and a loopback-only S3 stub.
const electron = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');

// Remove the profile after Chromium has finished flushing its session files.
if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), 's3-smoke-'));
  try {
    const result = require('node:child_process').spawnSync(electron, [__filename, dir], {
      stdio: 'inherit', env: { ...process.env, VITE_DEV_SERVER_URL: '' }, timeout: 40000,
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
const file = join(profile, 'sample.txt');
writeFileSync(file, 'upload smoke');
let uploaded;
const server = createServer(async (req, res) => {
  res.setHeader('ETag', '"sample"');
  if (req.method === 'PUT') {
    const body = [];
    for await (const data of req) body.push(data);
    uploaded = Buffer.concat(body).toString();
    res.end();
  } else if (req.headers.range === 'bytes=1-3') {
    res.writeHead(206, { 'Content-Range': 'bytes 1-3/5', 'Content-Length': 3 });
    res.end('bcd');
  } else if (req.url.startsWith('/sample')) {
    res.end('<ListBucketResult><Contents><Key>demo.txt</Key><Size>5</Size></Contents></ListBucketResult>');
  } else {
    res.end('<ListAllMyBucketsResult><Buckets><Bucket><Name>sample</Name></Bucket></Buckets></ListAllMyBucketsResult>');
  }
});

async function smoke(win) {
  win.hide();
  const page = win.webContents;
  const js = source => page.executeJavaScript(source);
  await once(page, 'did-finish-load');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const waitFor = selector => js(`new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Missing ' + ${JSON.stringify(selector)})), 6000);
    const timer = setInterval(() => {
      if (!document.querySelector(${JSON.stringify(selector)})) return;
      clearTimeout(timeout);
      clearInterval(timer);
      resolve(true);
    }, 20);
  })`);
  await waitFor('.app-container');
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
  assert.equal(await js("document.querySelector('.file-name').textContent"), 'demo.txt');
  await js("document.querySelector('.buckets-list li').click()");
  await waitFor('.file-row');
  page.debugger.attach();
  const { root } = await page.debugger.sendCommand('DOM.getDocument');
  const { nodeId } = await page.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '.file-toolbar input[type=file]' });
  await page.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] });
  page.debugger.detach();
  for (let attempt = 0; attempt < 100 && uploaded === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(uploaded, 'upload smoke');
  await js("desktopS3.disconnect('smoke')");
  console.log('Electron smoke passed: startup, sandbox, warning layout, S3 IPC, Range, connection form, browser and file upload.');
}

function finish(error) {
  if (error) console.error(error);
  server.close();
  app.exit(error ? 1 : 0);
}

setTimeout(() => finish(new Error('Smoke test timed out')), 25000).unref();
app.once('browser-window-created', (_event, win) => { smoke(win).then(() => finish(), finish); });
require('../dist/main/index.js');
