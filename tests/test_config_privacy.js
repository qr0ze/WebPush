'use strict';
// Actual server startup with disposable state; no real data or notifications.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const SERVER = path.join(__dirname, '..', 'server.js');
const TOKEN = 'synthetic-config-credential-only';

async function instance(root, { token, beforeStart } = {}) {
  const env = { ...process.env, PORT: '0', DATA_DIR: root, WEBPUSH_DELIVERY_MODE: 'disabled' };
  delete env.SEND_TOKEN;
  if (token) env.SEND_TOKEN = token;
  // Umask zero proves private config creation does not depend on inherited mode.
  const preload = path.join(root, 'umask.cjs');
  fs.writeFileSync(preload, 'process.umask(0);\n'
    + "const http=require('node:http'); const listen=http.Server.prototype.listen; "
    + "http.Server.prototype.listen=function(port,host,callback){return listen.call(this,port,'127.0.0.1',callback);};\n"
    + (beforeStart || ''));
  const child = spawn(process.execPath, ['--require', preload, SERVER], { env, stdio: ['ignore','pipe','pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = once(child, 'exit');
  for (let i = 0; i < 100; i++) {
    if (output.includes('[webpush] http on') || child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return { child, output: () => output, async stop() {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  } };
}

test('config creation and rewrite remain private while token and other config survive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-config-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  let running = await instance(root,{token:TOKEN});
  try {
    assert.ok(running.output().includes('[webpush] http on'));
    const file = path.join(root,'config.json');
    assert.equal(fs.statSync(file).mode & 0o777,0o600);
    assert.equal(JSON.parse(fs.readFileSync(file)).sendToken,TOKEN);
    assert.ok(!running.output().includes(TOKEN));
    await running.stop();
    fs.writeFileSync(file,JSON.stringify({sendToken:TOKEN,retained:'ordinary config'}));
    fs.chmodSync(file,0o644);
    running = await instance(root);
    assert.ok(running.output().includes('[webpush] http on'));
    assert.equal(fs.statSync(file).mode & 0o777,0o600);
    const config = JSON.parse(fs.readFileSync(file));
    assert.equal(config.sendToken,TOKEN);
    assert.equal(config.retained,'ordinary config');
    assert.match(config.dashboardToken,/^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(config.dashboardToken,TOKEN);
    assert.ok(!running.output().includes(config.dashboardToken));
    assert.ok(!running.output().includes(TOKEN));
  } finally { await running.stop(); }
});

test('corrupt credential JSON fails startup without quoting secret bytes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-config-corrupt-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'config.json');
  const corrupt=`{"sendToken":${TOKEN}}`;
  fs.writeFileSync(file,corrupt,{mode:0o600});
  const running=await instance(root);
  try {
    assert.equal(running.child.exitCode,1);
    assert.ok(running.output().includes('not valid JSON'));
    assert.ok(!running.output().includes(TOKEN));
    assert.equal(fs.readFileSync(file,'utf8'),corrupt);
  } finally { await running.stop(); }
});

test('an existing malformed management credential is refused rather than silently rotated', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webpush-dashboard-corrupt-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const file = path.join(root,'config.json');
  const original = JSON.stringify({sendToken:TOKEN,dashboardToken:''});
  fs.writeFileSync(file,original,{mode:0o600});
  const running = await instance(root);
  try {
    assert.equal(running.child.exitCode,1);
    assert.match(running.output(),/invalid or non-independent dashboard credential/);
    assert.equal(fs.readFileSync(file,'utf8'),original);
    assert.ok(!running.output().includes(TOKEN));
  } finally { await running.stop(); }
});

test('preexisting config staging symlink is preserved without following or overwriting it', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'webpush-config-stage-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,'unrelated');
  fs.writeFileSync(target,'preserve unrelated bytes');
  const beforeStart=`require('fs').symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(path.join(root,'config.json.tmp.'))}+process.pid);`;
  const running=await instance(root,{token:TOKEN,beforeStart});
  try {
    assert.equal(running.child.exitCode,1);
    assert.equal(fs.readFileSync(target,'utf8'),'preserve unrelated bytes');
    assert.equal(fs.existsSync(path.join(root,'config.json')),false);
    assert.ok(fs.readdirSync(root).some(name=>name.startsWith('config.json.tmp.')));
    assert.ok(!running.output().includes(TOKEN));
  } finally { await running.stop(); }
});
