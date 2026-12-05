const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const safety = require('../frontend/js/file_safety.js');

function file(name, type, bytes) {
  return { name, type, size: bytes.byteLength };
}

test('checks image extension, declared MIME, and trailing data against detected format', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgxcAAAAASUVORK5CYII=', 'base64');
  assert.equal(safety.inspect(file('pixel.png', 'image/png', png), png).ok, true);
  assert.match(safety.inspect(file('pixel.png', 'image/jpeg', png), png).reason, /MIME/);
  assert.match(safety.inspect(file('pixel.jpg', 'image/jpeg', png), png).reason, /extension/);
  const polyglot = Buffer.concat([png, Buffer.from('<script>alert(1)</script>')]);
  assert.match(safety.inspect(file('pixel.png', 'image/png', polyglot), polyglot).reason, /trailing data/);
});

test('rejects active SVG and deceptive double extensions', () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.match(safety.inspect(file('image.svg', 'image/svg+xml', svg), svg).reason, /SVG/);
  const bytes = Buffer.from('not an executable');
  assert.match(safety.inspect(file('photo.png.exe', 'application/octet-stream', bytes), bytes).reason, /double extension/);
});

test('fails closed when a file exceeds the in-memory scan limit', () => {
  const bytes = Buffer.from('x');
  const oversized = file('large.bin', 'application/octet-stream', bytes);
  oversized.size = safety.MAX_FILE_SIZE + 1;
  assert.match(safety.inspect(oversized, bytes).reason, /64 MiB/);
});

test('pinned YARA-X rules detect the EICAR test signature', async () => {
  const { default: init, Compiler } = await import('@virustotal/yara-x');
  const wasmPath = path.join(path.dirname(require.resolve('@virustotal/yara-x/package.json')), 'pkg/yara_x_js_bg.wasm');
  await init(new Uint8Array(fs.readFileSync(wasmPath)));
  const compiler = new Compiler();
  let rules;
  let scanner;
  try {
    compiler.addSource(fs.readFileSync(path.join(__dirname, '../frontend/security/yara_rules.yar'), 'utf8'));
    rules = compiler.build();
    scanner = rules.scanner();
    scanner.setTimeoutMs(5000);
    const sample = Buffer.from(String.raw`X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*`);
    const result = scanner.scan(new Uint8Array(sample));
    assert.equal(result.valid, true);
    assert.ok(result.matches.some((match) => match.identifier === 'malw_eicar'));
  } finally {
    scanner?.free();
    rules?.free();
    compiler.free();
  }
});
