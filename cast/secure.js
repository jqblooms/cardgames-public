/*
 * Cast Ahead end-to-end encryption, TV side. Mirrors Crypto.kt in the app:
 * ECDH P-256 -> key = SHA-256("castahead-v1" || shared secret);
 * video bytes AES-256-CTR (counter = 8-byte nonce || 64-bit block number); title AES-256-GCM.
 * The private key never leaves this page (not extractable) and is new each time the page loads.
 */
(function (global) {
  'use strict';
  var subtle = global.crypto && global.crypto.subtle;
  var LABEL = new TextEncoder().encode('castahead-v1');

  function unb64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function b64(buf) {
    var bytes = new Uint8Array(buf), bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  var keyPair = subtle ? subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) : Promise.reject(new Error('no WebCrypto'));

  var api = {
    available: !!subtle,

    publicKey: function () {
      return keyPair.then(function (kp) { return subtle.exportKey('spki', kp.publicKey); }).then(b64);
    },

    /** Session keys for one video, from the phone's one-time public key. */
    derive: function (peerSpkiB64) {
      return Promise.all([
        keyPair,
        subtle.importKey('spki', unb64(peerSpkiB64), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      ]).then(function (r) {
        return subtle.deriveBits({ name: 'ECDH', public: r[1] }, r[0].privateKey, 256);
      }).then(function (secret) {
        var data = new Uint8Array(LABEL.length + 32);
        data.set(LABEL, 0);
        data.set(new Uint8Array(secret), LABEL.length);
        return subtle.digest('SHA-256', data);
      }).then(function (raw) {
        return Promise.all([
          subtle.importKey('raw', raw, { name: 'AES-CTR' }, false, ['decrypt']),
          subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt'])
        ]);
      }).then(function (k) { return { ctr: k[0], gcm: k[1] }; });
    },

    /** Returns (ArrayBuffer, fileOffset multiple of 16) => Promise<ArrayBuffer>. */
    decryptor: function (keys, nonceB64) {
      var nonce = unb64(nonceB64);
      return function (ab, offset) {
        var counter = new Uint8Array(16);
        counter.set(nonce, 0);
        var block = Math.floor(offset / 16);
        var view = new DataView(counter.buffer);
        view.setUint32(8, Math.floor(block / 4294967296));
        view.setUint32(12, block >>> 0);
        return subtle.decrypt({ name: 'AES-CTR', counter: counter, length: 64 }, keys.ctr, ab);
      };
    },

    openText: function (keys, sealed) {
      return subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, keys.gcm, unb64(sealed.ct))
        .then(function (b) { return new TextDecoder().decode(b); });
    }
  };
  global.CastAheadCrypto = api;
})(typeof window !== 'undefined' ? window : this);
