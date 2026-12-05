(function (root) {
  'use strict';

  var MAX_FILE_SIZE = 64 * 1024 * 1024;
  var imageTypes = {
    '.png': { mime: 'image/png', format: 'png' },
    '.jpg': { mime: 'image/jpeg', format: 'jpeg' },
    '.jpeg': { mime: 'image/jpeg', format: 'jpeg' },
    '.gif': { mime: 'image/gif', format: 'gif' },
    '.webp': { mime: 'image/webp', format: 'webp' }
  };
  var imageSuffix = /\.(?:png|jpe?g|gif|webp|svg)$/i;
  var MAX_IMAGE_PIXELS = 40000000;

  function reject(reason) { return { ok: false, reason: reason }; }
  function ends(bytes, suffix) {
    if (bytes.length < suffix.length) return false;
    for (var i = 0; i < suffix.length; i++) if (bytes[bytes.length - suffix.length + i] !== suffix[i]) return false;
    return true;
  }
  function detect(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'png';
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
    if (bytes.length >= 6 && String.fromCharCode.apply(null, bytes.subarray(0, 6)).match(/^GIF8[79]a$/)) return 'gif';
    if (bytes.length >= 12 && String.fromCharCode.apply(null, bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode.apply(null, bytes.subarray(8, 12)) === 'WEBP') return 'webp';
    if (bytes.length >= 5 && String.fromCharCode.apply(null, bytes.subarray(0, 5)) === '%PDF-') return 'pdf';
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && [0x03, 0x05, 0x07].includes(bytes[2]) && [0x04, 0x06, 0x08].includes(bytes[3])) return 'zip';
    if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return 'pe';
    var prefix = String.fromCharCode.apply(null, bytes.subarray(0, Math.min(bytes.length, 256))).replace(/^\uFEFF?\s*/, '').toLowerCase();
    if (/^(?:<!doctype\s+html|<html\b|<svg\b|<\?xml\b)/.test(prefix)) return 'active-markup';
    return 'unknown';
  }
  function validateImageStructure(format, bytes) {
    if (format === 'png') {
      var offset = 8;
      while (offset + 12 <= bytes.length) {
        var length = bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
        var end = offset + 12 + length;
        if (!Number.isSafeInteger(length) || end > bytes.length) return false;
        var kind = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        if (kind === 'IEND') return length === 0 && end === bytes.length;
        offset = end;
      }
      return false;
    }
    if (format === 'jpeg') return ends(bytes, [0xff, 0xd9]);
    if (format === 'gif') return ends(bytes, [0x3b]);
    if (format === 'webp') {
      var size = bytes[4] + (bytes[5] << 8) + (bytes[6] << 16) + (bytes[7] << 24);
      return size >= 4 && (size >>> 0) + 8 === bytes.length;
    }
    return false;
  }
  function imageDimensions(format, bytes) {
    if (format === 'png' && bytes.length >= 29 && bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 13 && String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) === 'IHDR') {
      return { width: bytes[16] * 0x1000000 + (bytes[17] << 16) + (bytes[18] << 8) + bytes[19], height: bytes[20] * 0x1000000 + (bytes[21] << 16) + (bytes[22] << 8) + bytes[23] };
    }
    if (format === 'gif' && bytes.length >= 10) return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
    if (format === 'webp' && bytes.length >= 30) {
      var chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (chunk === 'VP8X') return { width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16), height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16) };
      if (chunk === 'VP8L' && bytes[20] === 0x2f) return { width: 1 + bytes[21] + ((bytes[22] & 0x3f) << 8), height: 1 + ((bytes[22] & 0xc0) >> 6) + (bytes[23] << 2) + ((bytes[24] & 0x0f) << 10) };
      if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
      return null;
    }
    if (format === 'jpeg') {
      var offset = 2;
      while (offset + 4 <= bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        while (bytes[offset] === 0xff) offset += 1;
        var marker = bytes[offset++];
        if (marker === 0xd9 || marker === 0xda) return null;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          return { height: (bytes[offset + 3] << 8) | bytes[offset + 4], width: (bytes[offset + 5] << 8) | bytes[offset + 6] };
        }
        var length = (bytes[offset] << 8) | bytes[offset + 1];
        if (length < 2 || offset + length > bytes.length) return null;
        offset += length;
      }
    }
    return null;
  }
  function inspect(file, bytes) {
    if (!file || !file.name || typeof file.name !== 'string') return reject('Invalid file name');
    if (file.size > MAX_FILE_SIZE || bytes.byteLength > MAX_FILE_SIZE) return reject('File exceeds the 64 MiB local inspection limit');
    if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(file.name)) return reject('File name contains hidden control characters');

    var name = file.name.toLowerCase();
    var extension = name.slice(name.lastIndexOf('.'));
    var format = detect(bytes);
    if (extension === '.svg' || extension === '.svgz') return reject('SVG images can contain active content');
    if (imageSuffix.test(name) && format === 'active-markup') return reject('Active markup cannot be shared as an image');
    if (/\.(?:png|jpe?g|gif|webp|svg)\.(?:exe|dll|scr|com|bat|cmd|ps1|vbs|js|mjs|html?)$/i.test(name)) return reject('Misleading double extension');

    var expectedImage = imageTypes[extension];
    if (expectedImage && format !== expectedImage.format) return reject('File extension does not match detected image format');
    var declaredMime = String(file.type || '').toLowerCase();
    if (expectedImage && declaredMime && declaredMime !== expectedImage.mime && declaredMime !== 'application/octet-stream') return reject('Declared MIME type does not match detected image format');
    if (declaredMime.startsWith('image/') && (!expectedImage || format !== expectedImage.format)) return reject('Declared MIME type does not match detected image format');
    if (declaredMime === 'application/pdf' && format !== 'pdf') return reject('Declared MIME type does not match detected PDF format');
    if (/^(?:application\/zip|application\/x-zip-compressed)$/.test(declaredMime) && format !== 'zip') return reject('Declared MIME type does not match detected archive format');
    if (/^(?:application\/x-msdownload|application\/x-executable)$/.test(declaredMime) && format !== 'pe') return reject('Declared MIME type does not match detected executable format');
    if (['png', 'jpeg', 'gif', 'webp'].includes(format)) {
      if (!expectedImage || !validateImageStructure(format, bytes)) return reject('Image has invalid structure or unexpected trailing data');
      var dimensions = imageDimensions(format, bytes);
      if (!dimensions || !dimensions.width || !dimensions.height || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) return reject('Image dimensions cannot be safely inspected');
      return { ok: true, format: format, image: true };
    }
    if (format === 'active-markup' || (file.type && /^image\/svg\+xml$/i.test(file.type))) return reject('Active content is not allowed');
    if (format === 'pdf' && extension !== '.pdf') return reject('File extension does not match detected PDF format');
    if (format === 'zip' && !/\.(?:zip|docx|xlsx|pptx|odt|ods|odp|epub|jar)$/i.test(name)) return reject('File extension does not match detected archive format');
    if (format === 'pe' && !/\.(?:exe|dll|sys|scr|com)$/i.test(name)) return reject('File extension does not match detected executable format');
    if (format !== 'unknown' && extension === '.bin') return { ok: true, format: format, image: false };
    return { ok: true, format: format, image: false };
  }

  var api = { MAX_FILE_SIZE: MAX_FILE_SIZE, MAX_IMAGE_PIXELS: MAX_IMAGE_PIXELS, detect: detect, inspect: inspect };
  root.HalonyxFileSafety = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
