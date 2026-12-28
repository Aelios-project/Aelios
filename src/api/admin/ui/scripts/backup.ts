// 全量备份和恢复 (接口见 src/api/backup.ts，zip 见 src/memory/transfer/zip.ts)。
// 一页页读、一段段写：电脑上的 Chrome 和 Edge 直接写进硬盘，别的浏览器攒成一个文件再下载。
export const ADMIN_SCRIPT_BACKUP = String.raw`    async loadBackup() {
      try {
        const data = await this.request('/v1/backup');
        Object.assign(this.backup, data.data, { loaded: true });
      } catch (error) { /* 不是主密钥，或者是还没更新的 Aelios：不显示 */ }
    },
    backupDay(value) {
      return value ? this.quoteTime(value).slice(0, 10) : '';
    },
    // 三十天没备份，或者用了两周还没备份过，在首页说一声。点了暂不的，三十天后再说。
    backupDue() {
      const day = 86400000;
      const book = this.backup;
      if (!book.loaded || book.snoozed || Date.now() - Number(localStorage.getItem('aelios.admin.backupLater') || 0) < 30 * day) return false;
      if (book.last) return Date.now() - Date.parse(book.last) > 30 * day;
      return Boolean(book.since) && Date.now() - Date.parse(book.since) > 14 * day;
    },
    backupLater() {
      localStorage.setItem('aelios.admin.backupLater', String(Date.now()));
      this.backup.snoozed = true;
    },
    backupTableName(name) {
      const names = { memories: ['记忆', 'Memories'], chat_archive: ['聊天档案', 'Chat archive'], messages: ['近期聊天', 'Recent chats'], journal_entries: ['手记', 'Journal'],
        notebook_pages: ['小本本', 'Notebook'], precious: ['珍贵', 'Keepsakes'], glossary: ['黑话', 'Glossary'], daily_log: ['日记', 'Diary'], collection_items: ['收藏', 'Collection'] };
      const found = names[name] || ['其他内容', 'Everything else'];
      return this.L(found[0], found[1]);
    },
    backupPercent() {
      const run = this.backup.run;
      return run && run.total ? Math.min(100, Math.floor(run.done / run.total * 100)) : 0;
    },
    // 手机网络会断一下：一步最多试四次。她自己停下的不算。
    async backupTry(run, step) {
      for (let tries = 1; ; tries += 1) {
        if (run.stop) throw new Error('stopped');
        try { return await step(); } catch (error) {
          if (tries === 4 || error.final) throw error;
          await new Promise(function(done) { window.setTimeout(done, tries * 1500); });
        }
      }
    },
    async backupFetch(path, options) {
      const opts = options || {};
      const response = await fetch(this.base() + path, { method: opts.method || 'GET', body: opts.body, headers: Object.assign({ Authorization: 'Bearer ' + this.apiKey }, opts.headers) });
      if (response.ok) return response;
      const said = await response.json().catch(function() { return null; });
      const error = new Error(said && said.error ? said.error.message : String(response.status));
      error.status = response.status;
      // 再试也一样的，不再试。
      error.final = response.status >= 400 && response.status < 500 && response.status !== 429;
      throw error;
    },
    async backupStart(kind) {
      const run = { kind: kind, name: '', done: 0, total: 0, stop: false };
      this.backup.run = run;
      this.backup.result = null;
      // 手机熄屏会断掉网络。
      try { backupAwake = await navigator.wakeLock.request('screen'); } catch (error) { backupAwake = null; }
      return this.backup.run;
    },
    backupEnd() {
      if (backupAwake) backupAwake.release().catch(function() {});
      backupAwake = null;
      this.backup.run = null;
    },
    async runBackup() {
      if (this.backup.run) return;
      const name = 'aelios-' + this.localDay(Date.now()) + '.zip';
      let disk = null;
      if (window.showSaveFilePicker) {
        // 要在点按钮的当下问存在哪里，等读完再问浏览器就不让了。
        try { disk = await (await window.showSaveFilePicker({ suggestedName: name, types: [{ accept: { 'application/zip': ['.zip'] } }] })).createWritable(); }
        catch (error) { if (error.name === 'AbortError') return; }
      }
      const run = await this.backupStart('save');
      const parts = [];
      try {
        const zip = window.AeliosZip.write(disk ? function(part) { return disk.write(part); } : function(part) { parts.push(new Blob([part])); });
        const missing = await this.backupInto(zip, run);
        await zip.close();
        if (disk) await disk.close();
        else this.saveBlob(new Blob(parts, { type: 'application/zip' }), name);
        // 日期没记上不算没备份成。
        await this.request('/v1/backup/done', { method: 'POST' }).then(function(saved) { this.backup.last = saved.data.last; }.bind(this), function() {});
        this.backup.result = { ok: true, text: missing.length ? this.L('备份完成。以下收藏的原件在存储中找不到，未能备份：', 'Backed up. The originals of these could not be found in storage: ') + missing.join('、') : this.L('备份完成', 'Backed up') };
      } catch (error) {
        if (disk) await disk.abort().catch(function() {});
        this.backup.result = { ok: false, text: run.stop ? this.L('已停止，未保存备份', 'Stopped. No backup was saved') : this.L('备份失败，请重试：', 'Backup failed: ') + error.message };
      } finally { this.backupEnd(); }
    },
    async backupInto(zip, run) {
      const self = this;
      const text = new TextEncoder();
      const info = (await this.backupTry(run, function() { return self.request('/v1/backup?all=1'); })).data;
      // 一行算一份，收藏每 20 KB 算一份，进度条才不会停在大文件上不动。
      run.total = info.tables.reduce(function(sum, table) { return sum + table.rows; }, 0) + Math.ceil(info.files.bytes / 20480);
      const items = [];
      const chats = {};
      const tables = {};
      for (const table of info.tables) {
        run.name = this.backupTableName(table.name);
        let lines = []; let size = 0; let part = 0; let after = 0; tables[table.name] = 0;
        const flush = async function() {
          if (!lines.length) return;
          part += 1;
          await zip.add('data/' + table.name + '-' + String(part).padStart(4, '0') + '.jsonl', text.encode(lines.join('\n') + '\n'));
          lines = []; size = 0;
        };
        while (after !== null) {
          const read = {};
          const page = (await this.backupTry(run, function() { return self.request('/v1/backup/rows?table=' + table.name + '&after=' + after); })).data;
          for (const row of page.rows) {
            const line = JSON.stringify(row);
            lines.push(line); size += line.length;
            if (table.name === 'collection_items') items.push(row);
            if (table.name === 'chat_archive') {
              const at = this.quoteTime(row.created_at);
              const file = row.namespace.replace(/[\\/:*?"<>|]/g, '_') + '/' + at.slice(0, 7);
              (read[file] = read[file] || []).push([row.created_at, '[' + at + '] ' + this.backupSpeaker(info.config, row) + '：' + row.content]);
            }
          }
          // 几年的聊天放在内存里手机吃不下：交给浏览器收着，写的时候一个月一个月拿出来。
          for (const file of Object.keys(read)) (chats[file] = chats[file] || []).push(new Blob([JSON.stringify(read[file])]));
          tables[table.name] += page.rows.length; run.done += page.rows.length; after = page.next;
          if (size > 8000000) await flush();
        }
        await flush();
      }
      // 给人看的一份：不用 Aelios 也能打开。
      for (const file of Object.keys(chats)) {
        const said = [];
        for (const part of chats[file]) for (const line of JSON.parse(await part.text())) said.push(line);
        said.sort(function(a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
        await zip.add('chats/' + file + '.txt', text.encode(said.map(function(line) { return line[1]; }).join('\n\n') + '\n'));
      }
      run.name = this.backupTableName('collection_items');
      const missing = [];
      for (const item of items) {
        // 存储没开着，一件都拿不到：别的照样备份，拿不到的写明。
        if (!info.files.storage) { missing.push(item.name); continue; }
        try {
          const file = await this.backupTry(run, async function() { return (await self.backupFetch('/v1/collection/' + item.id + '/file?namespace=' + encodeURIComponent(item.namespace))).blob(); });
          await zip.add('files/' + item.object_key, file);
        } catch (error) {
          // 备份的时候刚好删掉的，或者桶里早就没有的：别的照样备份。
          if (error.status !== 404) throw error;
          missing.push(item.name);
        }
        run.done += Math.ceil(item.size / 20480);
      }
      await zip.add('backup.json', text.encode(JSON.stringify({ format: 'aelios-backup', version: 1, made_at: new Date().toISOString(), tables: tables, files: items.length - missing.length, missing: missing, config: info.config }, null, 2)));
      await zip.add('README.txt', text.encode([
        'Aelios 备份 / Aelios backup',
        '',
        'chats/  聊天记录，可直接打开阅读 (chat history, plain text)',
        'files/  收藏的图片、视频和文件原件 (originals of the collection)',
        'data/   全部内容，每行一条 JSON (everything, one JSON object per line)',
        '',
        '恢复：在 Aelios 后台「导入导出 → 备份与恢复」中选择此 zip 文件。',
        'To restore: choose this zip under Import & export → Back up & restore in the Aelios admin.',
        '密钥不在备份中。 No keys are in this file.', ''].join('\r\n')));
      return missing;
    },
    backupSpeaker(config, row) {
      if (row.speaker) return row.speaker;
      const who = (config.identities || []).find(function(one) { return (one.namespace || one.slug) === row.namespace; }) || {};
      return row.role === 'user' ? who.userName || this.L('我', 'Me') : who.assistantName || this.L('助手', 'Assistant');
    },
    saveBlob(blob, name) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = name;
      document.body.appendChild(link); link.click(); link.remove();
      window.setTimeout(function() { URL.revokeObjectURL(url); }, 60000);
    },

    async pickBackup(file) {
      this.backup.found = null; this.backup.result = null;
      if (!file) return;
      try {
        const entries = await window.AeliosZip.open(file);
        const about = entries.find(function(entry) { return entry.name === 'backup.json'; });
        const made = about ? JSON.parse(await (await about.blob()).text()) : null;
        if (!made || made.format !== 'aelios-backup' || made.version !== 1) throw new Error('format');
        this.backup.found = { name: file.name, made: made, rows: Object.values(made.tables).reduce(function(sum, n) { return sum + n; }, 0) };
        // 条目带着文件的引用，不放进响应式的数据里。
        backupEntries = entries;
      } catch (error) {
        this.backup.result = { ok: false, text: this.L('不是 Aelios 的备份文件，或文件已损坏', 'Not an Aelios backup, or the file is damaged') };
      }
    },
    async runRestore() {
      const found = this.backup.found;
      if (!found || this.backup.run) return;
      const self = this;
      const run = await this.backupStart('restore');
      const count = { written: 0, had: 0, blocked: 0, unindexed: 0, lost: 0 };
      try {
        const info = (await this.backupTry(run, function() { return self.request('/v1/backup?all=1'); })).data;
        // 比这里新的 Aelios 存的：少写几张表也不会有人知道，先停下。
        if (Object.keys(found.made.tables).some(function(name) { return found.made.tables[name] && !info.tables.some(function(one) { return one.name === name; }); })) {
          throw new Error(this.L('该备份来自更新版本的 Aelios，请先更新', 'This backup was made by a newer Aelios. Update this one first'));
        }
        const files = found.made.files > 0 && info.files.storage;
        if (found.made.files > 0 && !files && !window.confirm(this.L('收藏的存储尚未开通，收藏的内容不会恢复。是否继续？', 'Collection storage is off, so the collection will not be restored. Continue?'))) return;
        run.total = found.rows;
        const spaces = {};
        for (const table of info.tables) {
          if (table.name === 'collection_items' && !files) continue;
          run.name = this.backupTableName(table.name);
          const parts = backupEntries.filter(function(one) { return one.name.indexOf('data/' + table.name + '-') === 0; });
          let read = 0;
          for (const entry of parts) {
            const lines = (await (await entry.blob()).text()).split('\n').filter(Boolean);
            read += lines.length;
            let batch = []; let size = 0;
            const send = async () => {
              if (!batch.length) return;
              if (table.name === 'collection_items') for (const row of batch) await this.restoreItem(run, row, count);
              else await this.restoreRows(run, table.name, batch, count);
              run.done += batch.length; batch = []; size = 0;
            };
            for (const line of lines) {
              if (batch.length === table.step || size + line.length > table.chars) await send();
              const row = JSON.parse(line);
              if (table.name === 'memories' || table.name === 'messages') spaces[row.namespace] = true;
              batch.push(row); size += line.length;
            }
            await send();
          }
          if (read !== (found.made.tables[table.name] || 0)) throw new Error(this.L('备份文件不完整，缺少部分内容：', 'The backup file is incomplete: ') + run.name);
        }
        run.name = this.L('重建搜索索引', 'Rebuilding the search index');
        for (const space of Object.keys(spaces)) {
          for (let more = 1; more; ) more = (await this.backupTry(run, function() { return self.request('/v1/backup/index', { method: 'POST', body: JSON.stringify({ namespace: space }) }); })).data.indexed;
        }
        // 新库还没有助手：把备份里的助手和设置也放回去。已经设好的不动。放不回去的话内容已经都在了，说一声就行。
        const config = found.made.config || {};
        let helpers = '';
        if ((config.identities || []).length && !(info.config.identities || []).length) {
          await this.request('/api/gateway/config', { method: 'PATCH', body: JSON.stringify({ identities: config.identities, settings: config.settings || {}, modelList: config.modelList || null }) })
            .catch((error) => { helpers = this.L('。助手和设置未能写入，请在设置中重新填写：', '. The assistants and settings could not be written; set them up again in Settings: ') + error.message; });
        }
        this.backup.found = null;
        this.backup.result = { ok: true, text: this.L('恢复完成：写入 ' + count.written + ' 条，已有 ' + count.had + ' 条未改动', 'Restored: ' + count.written + ' written, ' + count.had + ' already here and left as they are') +
          (count.blocked ? this.L('，' + count.blocked + ' 条未恢复（曾在此撤回，或与现有内容冲突）', ', ' + count.blocked + ' not restored (withdrawn here before, or in conflict with what is here)') : '') +
          (count.lost ? this.L('，' + count.lost + ' 件收藏在备份中没有原件，未恢复', ', ' + count.lost + ' of the collection have no original in the backup and were not restored') : '') +
          (count.unindexed ? this.L('。' + count.unindexed + ' 条的语义索引未建成，稍后用同一文件再恢复一次即可补上', '. ' + count.unindexed + ' could not be indexed for search by meaning; restore the same file again later to finish them') : '') + helpers };
      } catch (error) {
        this.backup.result = { ok: false, text: run.stop ? this.L('已停止。重新开始会从未写入的内容继续', 'Stopped. Starting again goes on with what is not written yet') : this.L('恢复失败，请重试：', 'Restore failed: ') + error.message };
      } finally { this.backupEnd(); }
    },
    async restoreRows(run, table, rows, count) {
      const self = this;
      try {
        const done = await this.backupTry(run, async function() { return (await self.backupFetch('/v1/backup/rows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ table: table, rows: rows }) })).json(); });
        count.written += done.data.written; count.blocked += done.data.held; count.had += rows.length - done.data.written - done.data.held; count.unindexed += done.data.unindexed || 0;
      } catch (error) {
        if (error.status !== 409) throw error;
        // 里面有回不来的：对半拆开，找出是哪一条，别的照样写。
        if (rows.length === 1) { count.blocked += 1; return; }
        const half = rows.length >> 1;
        await this.restoreRows(run, table, rows.slice(0, half), count);
        await this.restoreRows(run, table, rows.slice(half), count);
      }
    },
    // 先放原件再写目录：断在中间也不会留下一枚打不开的。
    async restoreItem(run, row, count) {
      const self = this;
      const here = await this.backupTry(run, async function() {
        try { await self.backupFetch('/v1/collection/' + row.id + '?namespace=' + encodeURIComponent(row.namespace)); return true; } catch (error) { if (error.status === 404) return false; throw error; }
      });
      if (here) { count.had += 1; return; }
      const entry = backupEntries.find(function(one) { return one.name === 'files/' + row.object_key; });
      if (!entry) { count.lost += 1; return; }
      const file = await entry.blob();
      await this.backupTry(run, function() { return self.backupFetch('/v1/backup/file?key=' + encodeURIComponent(row.object_key), { method: 'PUT', body: file, headers: { 'content-type': row.type } }); });
      await this.restoreRows(run, 'collection_items', [row], count);
    },`;
