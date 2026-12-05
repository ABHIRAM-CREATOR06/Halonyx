import init, { Compiler } from '/vendor/yara-x/yara_x_js.js';

var scannerPromise;

async function getScanner() {
  if (!scannerPromise) {
    scannerPromise = (async function () {
      await init();
      var response = await fetch('/security/yara_rules.yar', { cache: 'no-store' });
      if (!response.ok) throw new Error('YARA rules are unavailable');
      var compiler = new Compiler();
      try {
        compiler.addSource(await response.text());
        var rules = compiler.build();
        var scanner = rules.scanner();
        scanner.setTimeoutMs(5000);
        scanner.setMaxMatchesPerPattern(16);
        return { scanner: scanner, rules: rules };
      } finally {
        compiler.free();
      }
    })();
  }
  return scannerPromise;
}

async function inspectImage(bytes, format) {
  if (!['png', 'jpeg', 'gif', 'webp'].includes(format)) return;
  if (typeof createImageBitmap !== 'function') throw new Error('Sandboxed image inspection is unavailable');
  var mime = format === 'jpeg' ? 'image/jpeg' : 'image/' + format;
  var bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 40000000) {
      throw new Error('Image dimensions exceed the safe inspection limit');
    }
  } finally {
    bitmap.close();
  }
}

self.onmessage = async function (event) {
  var data = event.data || {};
  try {
    await inspectImage(data.bytes, data.format);
    var loaded = await getScanner();
    var result = loaded.scanner.scan(new Uint8Array(data.bytes));
    if (!result.valid) throw new Error('YARA scan failed');
    self.postMessage({ id: data.id, ok: true, matches: result.matches.map(function (match) { return match.identifier; }) });
  } catch (error) {
    self.postMessage({ id: data.id, ok: false, error: error && error.message ? error.message : 'Inspection failed' });
  }
};
