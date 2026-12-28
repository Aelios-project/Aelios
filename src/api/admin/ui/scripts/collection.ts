import { COLLECTION_FILE_MAX, COLLECTION_SHOWN_INLINE, COLLECTION_THUMB_MAX } from "../../../../db/v2/collection";

// 收藏：一本邮票册。图片和视频的小图在网页里缩好再存，列表直接带着，不用一张张去取原图。
export const ADMIN_SCRIPT_COLLECTION = String.raw`    async loadCollection(more) {
      const revision = this.spaceRevision;
      const book = this.collection;
      if (book.loading) return;
      book.loading = true;
      try {
        const data = await this.request(this.withNamespace('/v1/collection?limit=40&offset=' + (more ? book.next || 0 : 0)));
        if (revision !== this.spaceRevision) return;
        const rows = data.data || [];
        const had = {};
        if (more) book.items.forEach(function(item) { had[item.id] = true; });
        book.items = more ? book.items.concat(rows.filter(function(item) { return !had[item.id]; })) : rows;
        book.next = data.paging && data.paging.has_more ? data.paging.next_offset : null;
        book.storage = data.storage;
        book.loaded = true;
        this.fillThumbs(rows);
      } catch (error) {
        if (revision === this.spaceRevision) this.notify(error.message);
      } finally {
        if (revision === this.spaceRevision) book.loading = false;
      }
    },
    // 别的程序放进来的图没有小图 (服务器上画不了)：在这里一张张补上，存回去，下次就有了。太大的不拆开，手机吃不消。
    async fillThumbs(rows) {
      const revision = this.spaceRevision;
      const space = this.withNamespace('');
      for (const row of rows.filter(function(item) { return !item.thumb && /^image\//.test(item.type) && SHOWN_INLINE.test(item.type) && item.size <= 8388608; }).slice(0, 6)) {
        if (this.stampPlain[row.id]) continue;
        try {
          const response = await fetch(this.base() + '/v1/collection/' + row.id + '/file' + space, { headers: { Authorization: 'Bearer ' + this.apiKey } });
          const small = response.ok ? await this.stampThumb(new Blob([await response.blob()], { type: row.type })) : null;
          if (!small) { this.stampPlain[row.id] = true; continue; }
          await this.request('/v1/collection/' + row.id + space, { method: 'PATCH', body: JSON.stringify(small) });
          if (revision !== this.spaceRevision) return;
          const item = this.collection.items.find(function(one) { return one.id === row.id; });
          if (item) Object.assign(item, small);
        } catch (error) { return; }
      }
    },
    collectionYears() {
      const years = [];
      this.collection.items.forEach(function(item) {
        const year = item.item_date.slice(0, 4);
        if (!years.length || years[years.length - 1].year !== year) years.push({ year: year, items: [] });
        years[years.length - 1].items.push(item);
      });
      return years;
    },
    // 票面多宽多高：照图的比例，太长太扁的收一收；没有画面的文件一律竖着。
    stampRatio(item, opened) {
      const ratio = opened || (item.thumb && item.width && item.height ? item.width / item.height : 0.78);
      return Math.max(0.62, Math.min(2.5, ratio));
    },
    stampStyle(item) {
      const ratio = this.stampRatio(item);
      const height = ratio < 0.95 ? 120 : ratio < 1.2 ? 110 : ratio < 1.9 ? 98 : 128;
      const tilt = (parseInt(item.id.slice(-2), 16) % 27 - 13) / 10;
      return '--r:' + ratio.toFixed(3) + ';--sh:' + height + 'px;--tilt:' + tilt + 'deg';
    },
    markStyle(item) {
      return '--a:' + (parseInt(item.id.slice(-4, -2), 16) % 41 - 22) + 'deg';
    },
    stampKind(item) {
      if (/^(image|video|audio)\//.test(item.type)) return item.type.split('/')[0];
      const ext = this.stampExt(item);
      if (ext === 'HTML') return 'page';
      return /^(PDF|MD|TXT|DOCX?|PAGES|RTF|CSV|XLSX?|PPTX?|JSON|EPUB)$/.test(ext) ? 'doc' : 'parcel';
    },
    stampArt(item) {
      const kind = this.stampKind(item);
      return '#art-' + (kind === 'image' ? 'picture' : kind === 'video' ? 'film' : kind);
    },
    stampExt(item) {
      const ext = (String(item.name).match(/\.([A-Za-z0-9]{1,5})$/) || [])[1] || '';
      return ext.toUpperCase().replace(/^HTM$/, 'HTML');
    },
    // 邮戳盖在右上角：那一块暗就用浅色的墨，不然看不见。
    stampInk(item, img) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 6;
        const at = canvas.getContext('2d');
        at.drawImage(img, img.naturalWidth * 0.55, 0, img.naturalWidth * 0.45, img.naturalHeight * 0.45, 0, 0, 6, 6);
        const px = at.getImageData(0, 0, 6, 6).data;
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11;
        item.pale = sum / 36 < 105;
      } catch (error) { item.pale = false; }
    },
    localDay(value) {
      const day = new Date(value);
      return day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
    },
    // 缩成一张小图：图片直接画，视频取开头一帧。浏览器打不开的 (HEIC 之类) 就没有小图，用画好的票面。
    async stampThumb(file) {
      const kind = file.type.split('/')[0];
      if (kind !== 'image' && kind !== 'video') return null;
      const url = URL.createObjectURL(file);
      try {
        const source = await new Promise(function(resolve, reject) {
          const timer = window.setTimeout(function() { reject(new Error('timeout')); }, 15000);
          const done = function(value) { window.clearTimeout(timer); resolve(value); };
          const fail = function() { window.clearTimeout(timer); reject(new Error('unreadable')); };
          if (kind === 'image') {
            const img = new Image();
            img.onload = function() { done(img); };
            img.onerror = fail;
            img.src = url;
          } else {
            const video = document.createElement('video');
            video.muted = true; video.playsInline = true; video.preload = 'auto';
            video.onloadeddata = function() { video.currentTime = Math.min(0.3, (video.duration || 1) / 2); };
            video.onseeked = function() { done(video); };
            video.onerror = fail;
            video.src = url;
            // iPhone 上不进页面的视频要叫一声才开始读。
            video.load();
          }
        });
        const width = source.naturalWidth || source.videoWidth;
        const height = source.naturalHeight || source.videoHeight;
        if (!width || !height) return null;
        for (const side of [420, 320, 220]) {
          const scale = Math.min(1, side / Math.max(width, height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          const at = canvas.getContext('2d');
          at.fillStyle = '#fff';
          at.fillRect(0, 0, canvas.width, canvas.height);
          at.drawImage(source, 0, 0, canvas.width, canvas.height);
          let thumb = canvas.toDataURL('image/webp', 0.78);
          // 不会写 webp 的浏览器会默默给一张 png，那就改用 jpeg。
          if (thumb.indexOf('data:image/webp') !== 0) thumb = canvas.toDataURL('image/jpeg', 0.78);
          if (thumb.length <= THUMB_MAX) return { thumb: thumb, width: width, height: height };
        }
        return null;
      } catch (error) {
        return null;
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    // fetch 报不出传了多少，大文件用 XHR 看进度。
    sendFile(path, file, progress) {
      const self = this;
      return new Promise(function(resolve, reject) {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', self.base() + path);
        xhr.setRequestHeader('Authorization', 'Bearer ' + self.apiKey);
        xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
        xhr.upload.onprogress = function(event) { if (event.lengthComputable) progress(event.loaded / event.total); };
        xhr.onload = function() {
          let data = null;
          try { data = JSON.parse(xhr.responseText); } catch (error) { data = null; }
          if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
          else reject(new Error(data && data.error ? data.error.message : xhr.status + ''));
        };
        xhr.onerror = function() { reject(new Error(self.L('网络中断', 'Connection lost'))); };
        xhr.send(file);
      });
    },
    async addToCollection(list) {
      const files = Array.from(list || []);
      if (!files.length || this.collectionUp || !this.collection.storage) return;
      const revision = this.spaceRevision;
      const failed = [];
      this.collectionUp = { total: files.length, at: 0, part: 0, name: '' };
      const state = this.collectionUp;
      // 传到一半换了空间，这一件剩下的事仍在原来的空间里做完。
      const space = this.withNamespace('');
      for (const file of files) {
        state.at += 1; state.part = 0; state.name = file.name;
        if (!file.size || file.size > FILE_MAX) {
          failed.push(file.name + this.L(file.size ? '（超过 95 MB）' : '（空文件）', file.size ? ' (over 95 MB)' : ' (empty)'));
          continue;
        }
        try {
          const small = await this.stampThumb(file);
          if (revision !== this.spaceRevision) break;
          const saved = await this.sendFile('/v1/collection' + space + '&name=' + encodeURIComponent(file.name) + '&date=' + this.localDay(file.lastModified || Date.now()), file,
            function(part) { state.part = part; });
          if (small) await this.request('/v1/collection/' + saved.data.id + space, { method: 'PATCH', body: JSON.stringify(small) }).catch(function() {});
        } catch (error) {
          failed.push(file.name + this.L('（', ' (') + error.message + this.L('）', ')'));
        }
      }
      this.collectionUp = null;
      if (revision !== this.spaceRevision) return;
      await this.loadCollection();
      if (failed.length) window.alert(this.L('以下文件未能添加：', 'These files could not be added:') + '\n' + failed.join('\n'));
      else this.notify(this.L('已添加', 'Added'));
    },
    async openStamp(item) {
      const draft = this.stampDrafts[item.id] || { note: item.note, date: item.item_date };
      const view = { id: item.id, url: '', broken: false, ratio: 0, back: false, turning: false, note: draft.note, date: draft.date };
      this.stampView = view;
      // 手机上按返回键是合上这一枚，不是离开后台。
      if (!(history.state && history.state.stamp)) history.pushState({ stamp: true }, '');
      try {
        const data = await this.request(this.withNamespace('/v1/collection/' + item.id + '/ticket'), { method: 'POST' });
        if (this.stampView && this.stampView.id === item.id) this.stampView.url = this.base() + data.data.url;
      } catch (error) {
        if (this.stampView && this.stampView.id === item.id) this.notify(error.message);
      }
    },
    stampItem() {
      const view = this.stampView;
      return (view && this.collection.items.find(function(item) { return item.id === view.id; })) || { id: 'col_0000', name: '', type: '', note: '', item_date: '', serial: 0, size: 0 };
    },
    // 抽出来看时放原件的网址；浏览器放不了的类型、放不出来的，给空的，页面用小图或画好的票面。
    stampSrc() {
      const view = this.stampView;
      const type = this.stampItem().type;
      return view && !view.broken && (SHOWN_INLINE.test(type) || type === 'image/svg+xml') ? view.url : '';
    },
    closeStamp() {
      this.leaveStamp();
      if (history.state && history.state.stamp) history.back();
    },
    // 关掉、按返回键、点旁边：背面写了没存的，替她存上。没存成的字留着，再打开这一枚时还在背面。
    leaveStamp() {
      this.writeStamp();
      this.stampView = null;
    },
    stampWritten() {
      const view = this.stampView;
      const item = this.stampItem();
      return Boolean(view) && item.serial > 0 && (view.note !== item.note || Boolean(view.date) && view.date !== item.item_date);
    },
    flipStamp() {
      const view = this.stampView;
      if (!view || view.turning) return;
      const self = this;
      if (view.back) this.writeStamp();
      view.turning = true;
      window.setTimeout(function() {
        if (self.stampView && self.stampView.id === view.id) { self.stampView.back = !self.stampView.back; self.stampView.turning = false; }
      }, 170);
    },
    async writeStamp() {
      const view = this.stampView;
      if (!this.stampWritten()) {
        // 改回了原样：上次没存成的不要了。跟页面上一样的那份可能还在存，留着，存成了自己会删。
        const draft = view && this.stampDrafts[view.id];
        if (draft && (draft.note !== view.note || draft.date !== view.date)) delete this.stampDrafts[view.id];
        return;
      }
      const item = this.stampItem();
      const before = { note: item.note, item_date: item.item_date };
      const order = this.collection.items;
      const place = function() { order.sort(function(a, b) { return a.item_date === b.item_date ? b.serial - a.serial : a.item_date < b.item_date ? 1 : -1; }); };
      // 先照新的显示，没存上再改回来并说一声。
      item.note = view.note;
      if (view.date) item.item_date = view.date;
      if (item.item_date !== before.item_date) place();
      const drafts = this.stampDrafts;
      const draft = drafts[item.id] = { note: view.note, date: view.date };
      try {
        await this.request(this.withNamespace('/v1/collection/' + item.id), { method: 'PATCH', body: JSON.stringify({ note: item.note, date: item.item_date }) });
        // 等的时候又写了别的，那份归后一次管。
        if (drafts[item.id] === draft) delete drafts[item.id];
      } catch (error) {
        // 后来又改过的，由后一次说了算。
        if (drafts[item.id] === draft) { Object.assign(item, before); place(); }
        this.notify(this.L('保存失败，请重试：', 'Could not save: ') + error.message);
      }
    },
    async removeStamp() {
      const item = this.stampItem();
      if (!this.stampView || !window.confirm(this.L('确认删除「' + item.name + '」？文件会一起删除，无法恢复。', 'Delete “' + item.name + '”? The file is deleted too and cannot be restored.'))) return;
      try {
        await this.request(this.withNamespace('/v1/collection/' + item.id), { method: 'DELETE' });
        this.collection.items = this.collection.items.filter(function(other) { return other.id !== item.id; });
        if (this.collection.next !== null) this.collection.next = Math.max(0, this.collection.next - 1);
        this.closeStamp();
        this.notify(this.L('已删除', 'Deleted'));
      } catch (error) {
        this.notify(error.message);
      }
    },
    fileSize(bytes) {
      return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
    },`
  .replace("THUMB_MAX", String(COLLECTION_THUMB_MAX))
  .replace("FILE_MAX", String(COLLECTION_FILE_MAX))
  .replaceAll("SHOWN_INLINE", () => String(COLLECTION_SHOWN_INLINE));
