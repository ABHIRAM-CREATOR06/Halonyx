(function (root) {
  'use strict';

  var worker;
  var nextId = 1;
  var pending = new Map();

  function failWorker(message) {
    if (worker) worker.terminate();
    worker = null;
    pending.forEach(function (entry) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    });
    pending.clear();
  }

  function getWorker() {
    if (worker) return worker;
    worker = new Worker('/js/file_scan_worker.js', { type: 'module' });
    worker.onmessage = function (event) {
      var result = event.data || {};
      var entry = pending.get(result.id);
      if (!entry) return;
      pending.delete(result.id);
      clearTimeout(entry.timer);
      if (result.ok) entry.resolve(result.matches || []);
      else entry.reject(new Error(result.error || 'File inspection failed'));
    };
    worker.onerror = function () { failWorker('File inspection worker failed'); };
    return worker;
  }

  async function inspectAndScan(file) {
    if (!root.HalonyxFileSafety) throw new Error('File safety checks are unavailable');
    if (!file || file.size > root.HalonyxFileSafety.MAX_FILE_SIZE) throw new Error('File exceeds the 64 MiB local inspection limit');
    var bytes = await file.arrayBuffer();
    var inspection = root.HalonyxFileSafety.inspect(file, new Uint8Array(bytes));
    if (!inspection.ok) throw new Error(inspection.reason);

    var id = nextId++;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        failWorker('File inspection timed out');
      }, 15000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        getWorker().postMessage({ id: id, bytes: bytes, format: inspection.format }, [bytes]);
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  root.HalonyxFileScan = { inspectAndScan: inspectAndScan };
})(typeof window !== 'undefined' ? window : globalThis);
