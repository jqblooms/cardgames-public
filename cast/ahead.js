/*
 * Cast Ahead read-ahead engine.
 *
 * Plays an MP4/MOV served by the phone through Media Source Extensions instead of letting the
 * browser fetch it (the browser only reads a few seconds ahead). It downloads the file in large
 * ranges from the current position onwards and appends it to the TV's media buffers until the TV
 * refuses more (QuotaExceededError: the TV's real limit). As playback moves on, data well behind
 * the playhead is dropped to make room and downloading carries on, so the buffer stays as far ahead
 * as the TV can hold. Seeking inside the buffer is instant; seeking outside it restarts download
 * from there.
 *
 * mp4box.js converts the plain MP4 into fragments that MSE accepts, without re-encoding.
 * Needs: MP4Box (mp4box.all.js), MediaSource. No Cast dependencies (testable in a browser).
 */
(function (global) {
  'use strict';

  var PROBE_CHUNK = 1 << 20;        // 1 MB while looking for the file's index (moov)
  var CHUNK = 4 << 20;              // 4 MB per request afterwards
  var KEEP_BEHIND = 5;              // seconds kept behind the playhead once the buffer is full
  var SEGMENT_SECONDS = 2;          // fragment length handed to the TV

  function AheadPlayer(url, opts) {
    opts = opts || {};
    this.url = url;
    this.size = opts.size > 0 ? opts.size : 0;
    this.log = opts.log || function () {};
    this.decrypt = opts.decrypt || null;
    this.knownDuration = opts.duration > 0 ? opts.duration : 0;  // seconds, from the phone               // (ArrayBuffer, fileOffset) => Promise<ArrayBuffer>
    this.maxBufferBytes = opts.maxBufferBytes || 0;   // testing only: fake a small TV limit
    this.pos = 0;
    this.gen = 0;
    this.destroyed = false;
    this.tracks = [];
    this.full = false;
    this.wakers = [];
    this.appendedBytes = 0;
    this.abort = null;
  }

  AheadPlayer.prototype.fetchRange = function (want, len, signal) {
    // Encrypted streams decrypt in 16-byte blocks: fetch from the block boundary, trim after.
    var start = this.decrypt ? want - (want % 16) : want;
    var end = want + len - 1;
    if (this.size) end = Math.min(end, this.size - 1);
    var self = this;
    return fetch(this.url, { headers: { Range: 'bytes=' + start + '-' + end }, signal: signal, cache: 'no-store' })
      .then(function (r) {
        // 416: past the end (a file still being converted has just finished). 503: not converted yet.
        if (r.status === 416) {
          var t416 = parseInt(((r.headers.get('Content-Range') || '').split('/')[1]), 10);
          if (t416 >= 0) self.size = t416; else if (!self.size) self.size = start;
          var eof = new ArrayBuffer(0);
          eof.eof = true;
          return eof;
        }
        if (r.status === 503) { var busy = new Error('phone still converting'); busy.notReady = true; throw busy; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        var cr = r.headers.get('Content-Range');
        if (cr && !self.size) {
          var total = parseInt(cr.split('/')[1], 10);
          if (total > 0) self.size = total;
        }
        if (r.status === 200 && start > 0) throw new Error('server ignored Range');
        return r.arrayBuffer();
      })
      .then(function (ab) {
        if (ab.eof) return ab;
        return self.decrypt ? self.decrypt(ab, start) : ab;
      })
      .then(function (ab) {
        if (ab.eof) return ab;
        if (want > start) ab = ab.slice(want - start);
        ab.fileStart = want;
        return ab;
      });
  };

  /* A file this page can't play as it is (not really an MP4, or no index): code "codec" asks the phone to
   * convert it, like a codec the TV can't decode. */
  function notMp4(msg) {
    var e = new Error(msg);
    e.code = 'codec';
    return e;
  }

  /** Reads the file's index and checks the TV can decode it. Rejects if this file can't use MSE. */
  AheadPlayer.prototype.probe = function () {
    var self = this;
    if (typeof MP4Box === 'undefined') return Promise.reject(new Error('mp4box missing'));
    if (typeof MediaSource === 'undefined') return Promise.reject(new Error('no MediaSource'));
    var file = this.file = MP4Box.createFile();
    var info = null;
    var error = null;
    file.onReady = function (i) { info = i; };
    file.onError = function (e) { error = e; };
    var pos = 0;
    var steps = 0;
    var waits = 0;

    function step() {
      if (info) return finish();
      if (error) throw notMp4('not a readable MP4: ' + error);
      if (++steps > 40 || (self.size && pos >= self.size)) throw notMp4('no MP4 index found');
      return self.fetchRange(pos, PROBE_CHUNK).then(function (ab) {
        if (ab.eof) throw notMp4('no MP4 index found');
        var next = file.appendBuffer(ab);
        pos = next > pos ? next : pos + ab.byteLength;
        return step();
      }, function (e) {
        if (e.notReady && ++waits < 300) { steps--; return new Promise(function (r) { setTimeout(r, 1000); }).then(step); }
        throw e;
      });
    }

    function finish() {
      var v = info.videoTracks[0];
      var a = info.audioTracks[0];
      if (!v) throw notMp4('no video track');
      var picked = [v].concat(a ? [a] : []);
      self.duration = info.duration / info.timescale;
      if (!(self.duration > 0) && v.duration) self.duration = v.duration / v.timescale;
      if (!(self.duration > 0) && self.knownDuration) self.duration = self.knownDuration;
      self.tracks = picked.map(function (t) {
        var kind = t === v ? 'video' : 'audio';
        var mime = kind + '/mp4; codecs="' + t.codec + '"';
        if (!MediaSource.isTypeSupported(mime)) {
          var unsupported = new Error('TV can\'t decode ' + t.codec);
          unsupported.code = 'codec';
          throw unsupported;
        }
        var secs = t.duration && t.timescale ? t.duration / t.timescale : self.duration;
        var perSec = secs > 0 && t.nb_samples > 0 ? t.nb_samples / secs : (kind === 'video' ? 30 : 47);
        return {
          id: t.id, kind: kind, mime: mime,
          nbSamples: Math.max(10, Math.round(perSec * SEGMENT_SECONDS)),
          queue: [], sb: null, last: false
        };
      });
      self.info = info;
      self.log('MSE ok: ' + self.tracks.map(function (t) { return t.mime; }).join(', ') +
        ', ' + Math.round(self.duration) + 's, ' + Math.round(self.size / 1048576) + ' MB');
      return self;
    }

    return Promise.resolve().then(step);
  };

  /** Creates the MediaSource; returns the blob: URL to give to the <video>. */
  AheadPlayer.prototype.attach = function (video) {
    var self = this;
    this.video = video;
    this.ms = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.ms);
    this.ms.addEventListener('sourceopen', function () { self.onOpen(); }, { once: true });
    this.onSeeking = function () { self.seeking(); };
    this.onTime = function () { self.wake(); self.tracks.forEach(function (t) { self.pump(t); }); };
    video.addEventListener('seeking', this.onSeeking);
    video.addEventListener('timeupdate', this.onTime);
    return this.objectUrl;
  };

  AheadPlayer.prototype.onOpen = function () {
    var self = this;
    var file = this.file;
    if (this.duration > 0) this.ms.duration = this.duration;
    this.tracks.forEach(function (t) {
      t.sb = self.ms.addSourceBuffer(t.mime);
      t.sb.addEventListener('updateend', function () { self.pump(t); self.maybeEnd(); });
      file.setSegmentOptions(t.id, t, { nbSamples: t.nbSamples });
    });
    file.onSegment = function (id, t, buffer, sampleNum, last) {
      t.queue.push({ buf: buffer, sampleNum: sampleNum, last: last, gen: self.gen });
      self.pump(t);
    };
    file.initializeSegmentation().forEach(function (seg) {
      seg.user.queue.push({ buf: seg.buffer, init: true, gen: self.gen });
    });
    this.pos = file.seek(0, true).offset;
    file.start();
    this.tracks.forEach(function (t) { self.pump(t); });
    this.loop();
  };

  /** Appends the next fragment for a track; on "buffer full" makes room or waits for playback. */
  AheadPlayer.prototype.pump = function (t) {
    if (this.destroyed || !t.sb || t.sb.updating || !t.queue.length) return;
    if (this.ms.readyState === 'closed') return;
    var item = t.queue[0];
    if (!item.init && item.gen !== this.gen) { t.queue.shift(); return this.pump(t); }
    try {
      if (!item.init && this.maxBufferBytes && this.bufferedBytesEstimate() > this.maxBufferBytes) {
        var fake = new Error('fake quota'); fake.name = 'QuotaExceededError'; throw fake;
      }
      t.sb.appendBuffer(item.buf);
      t.queue.shift();
      this.appendedBytes += item.buf.byteLength;
      if (!item.init) {
        this.file.releaseUsedSamples(t.id, item.sampleNum);
        if (item.last) t.last = true;
      }
      if (this.full) { this.full = false; }
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        this.full = true;
        this.evict(t);
      } else {
        this.log('append failed: ' + e.message);
      }
    }
  };

  /** Removes data that isn't needed: well behind the playhead, or ahead of a gap after a seek back. */
  AheadPlayer.prototype.evict = function (t) {
    if (t.sb.updating) return;
    var now = this.video.currentTime;
    var b = t.sb.buffered;
    if (!b.length) return;
    var behind = now - KEEP_BEHIND;
    if (b.start(0) < behind - 1) {
      t.sb.remove(0, behind);
      return;
    }
    // A later, disconnected range (left over from before a seek) is less useful than continuing.
    for (var i = 0; i < b.length; i++) {
      if (b.start(i) > now + 1 && (i === 0 || b.end(i - 1) < b.start(i) - 0.5) && b.start(i) > this.contiguousEnd(t, now) + 0.5) {
        t.sb.remove(b.start(i), Infinity);
        return;
      }
    }
    // Truly full of useful data: wait for playback to move on (timeupdate retries).
  };

  AheadPlayer.prototype.contiguousEnd = function (t, time) {
    var b = t.sb ? t.sb.buffered : null;
    if (!b) return time;
    for (var i = 0; i < b.length; i++) {
      if (b.start(i) - 0.3 <= time && time < b.end(i) + 0.3) return b.end(i);
    }
    return time;
  };

  AheadPlayer.prototype.isBuffered = function (time) {
    var self = this;
    return this.tracks.every(function (t) { return self.contiguousEnd(t, time) > time + 0.5; });
  };

  AheadPlayer.prototype.seeking = function () {
    var time = this.video.currentTime;
    if (this.isBuffered(time)) return;
    // Outside the buffer: drop what's queued and download from the new position.
    this.gen++;
    if (this.abort) this.abort.abort();
    this.tracks.forEach(function (t) { t.queue = t.queue.filter(function (q) { return q.init; }); t.last = false; });
    var s = this.file.seek(time, true);
    this.pos = s.offset;
    this.flushed = false;
    this.ended = false;
    this.full = false;
    this.log('seek to ' + time.toFixed(1) + 's: downloading from byte ' + s.offset);
    this.wake();
  };

  AheadPlayer.prototype.backlogged = function () {
    return this.full || this.tracks.some(function (t) { return t.queue.length > 2; });
  };

  AheadPlayer.prototype.wait = function (ms) {
    var self = this;
    return new Promise(function (resolve) {
      var timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); var i = self.wakers.indexOf(done); if (i >= 0) self.wakers.splice(i, 1); resolve(); }
      self.wakers.push(done);
    });
  };

  AheadPlayer.prototype.wake = function () {
    this.wakers.slice().forEach(function (w) { w(); });
  };

  /** Download loop: keeps fetching forward until the file ends or the TV's buffer is full. */
  AheadPlayer.prototype.loop = function () {
    var self = this;
    var failures = 0;

    function next() {
      if (self.destroyed) return;
      if (self.size && self.pos >= self.size) {
        if (!self.flushed) { self.flushed = true; self.file.flush(); }
        return self.wait(2000).then(next);
      }
      if (self.backlogged()) return self.wait(1000).then(next);
      var gen = self.gen;
      var start = self.pos;
      self.abort = typeof AbortController !== 'undefined' ? new AbortController() : null;
      return self.fetchRange(start, CHUNK, self.abort && self.abort.signal).then(function (ab) {
        failures = 0;
        if (self.destroyed || gen !== self.gen) return next();
        if (ab.eof) return next();   // size is now known: the top of the loop finishes up
        var n = self.file.appendBuffer(ab);
        if (gen === self.gen) self.pos = n > start ? n : start + ab.byteLength;
        return next();
      }, function (e) {
        if (self.destroyed) return;
        if (gen !== self.gen) return next();
        if (e.notReady) return self.wait(1000).then(next);   // playback caught up with conversion
        failures++;
        self.log('download error (' + e.message + '), retrying');
        return self.wait(Math.min(10000, 500 * failures)).then(next);
      });
    }
    next();
  };

  AheadPlayer.prototype.maybeEnd = function () {
    if (this.ended || this.ms.readyState !== 'open') return;
    var done = this.tracks.every(function (t) { return t.last && !t.queue.length && !t.sb.updating; });
    if (done) {
      this.ended = true;
      try { this.ms.endOfStream(); } catch (e) { /* ignore */ }
    }
  };

  AheadPlayer.prototype.bufferedBytesEstimate = function () {
    var t = this.tracks[0];
    if (!this.video || !t || !t.sb) return 0;
    var secs = 0;
    var b = t.sb.buffered;
    for (var i = 0; i < b.length; i++) secs += b.end(i) - b.start(i);
    if (!secs) return 0;
    // Bytes per second of video: from the file size, or (size unknown while converting) from what
    // has been downloaded so far.
    var rate = this.size && this.duration > 0 ? this.size / this.duration
      : (b.length ? this.pos / b.end(b.length - 1) : 0);
    return secs * rate;
  };

  /** For the on-screen line and the phone: how far ahead is buffered right now. */
  AheadPlayer.prototype.status = function () {
    var now = this.video ? this.video.currentTime : 0;
    var self = this;
    var end = Math.min.apply(null, this.tracks.map(function (t) { return self.contiguousEnd(t, now); }));
    return {
      mode: 'ahead',
      ahead: Math.max(0, end - now),
      bufferedBytes: Math.round(this.bufferedBytesEstimate()),
      full: this.full,
      done: !!this.ended && end >= this.duration - 1
    };
  };

  AheadPlayer.prototype.destroy = function () {
    this.destroyed = true;
    this.gen++;
    if (this.abort) this.abort.abort();
    this.wake();
    if (this.video) {
      this.video.removeEventListener('seeking', this.onSeeking);
      this.video.removeEventListener('timeupdate', this.onTime);
    }
    if (this.file) { try { this.file.stop(); } catch (e) { /* ignore */ } }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
  };

  global.AheadPlayer = AheadPlayer;
})(typeof window !== 'undefined' ? window : this);
