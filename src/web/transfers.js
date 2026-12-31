export function transferPanel({ request, post, formatBytes, fail, say }) {
  const get = id => document.getElementById('transfer-' + id);
  const statuses = { managed: '可清理', active: '传输中', modified: '已改动', untracked: '手动保留', partial: '未完成' };
  const size = 25;
  let searchTimer;
  let offset = 0, history = false, revision = 0, preview = null, busy = false;

  function clearPreview() {
    preview = null;
    get('delete').disabled = true;
    get('preview-result').hidden = true;
    get('candidates').textContent = '';
  }
  function row(file) {
    const element = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    const origin = document.createElement('span');
    const bytes = document.createElement('span');
    const badge = document.createElement('span');
    const date = document.createElement('time');
    title.textContent = history ? file.localPath : file.name;
    origin.textContent = file.remotePath ? `${file.connectionName} · ${file.remotePath}` : '本机文件';
    if (history && file.elapsedMs) {
      const elapsed = file.elapsedMs < 1000 ? file.elapsedMs + ' ms' : (file.elapsedMs / 1000).toFixed(1) + ' 秒';
      origin.textContent += ` · ${file.files} 个文件 · ${elapsed}`;
    }
    info.append(title, origin);
    bytes.textContent = formatBytes(file.bytes);
    date.dateTime = history ? file.completedAt : file.modifiedAt;
    date.textContent = new Date(date.dateTime).toLocaleString('zh-CN', {hour12: false});
    badge.className = 'transfer-badge';
    badge.textContent = history
      ? (file.direction === 'upload' ? '↑ 上传' : '↓ 下载') + (file.verified ? ' · 已校验' : '')
      : statuses[file.status];
    if (file.status === 'managed' || file.verified) badge.classList.add('blue');
    if (file.sha256) badge.title = 'SHA-256 ' + file.sha256;
    element.append(info, bytes, date, badge);
    return element;
  }
  async function load() {
    clearTimeout(searchTimer);
    const current = ++revision;
    clearPreview();
    const query = get('search').value.trim();
    const data = await request('/transfers?' + new URLSearchParams({
      fileLimit: history ? 0 : size, fileOffset: history ? 0 : offset, fileQuery: history ? '' : query,
      sortBy: get('sort').value, historyOffset: history ? offset : 0, historyLimit: history ? size : 0,
    }));
    if (revision !== current) return;
    const total = history ? data.historyCount : data.matchedFiles;
    if (offset && offset >= total) { offset = 0; return load(); }
    get('path').textContent = data.root;
    get('summary').textContent = history ? `${data.historyCount} 条传输记录` : `${data.totalFiles} 个文件 · ${formatBytes(data.totalBytes)}`;
    const entries = history ? data.history : data.files;
    get('list').replaceChildren(...entries.map(row));
    get('empty').hidden = entries.length > 0;
    get('empty').textContent = history ? '暂无已完成的传输记录' : query ? '没有匹配的文件' : '中转目录为空。使用 ssh_download 时省略 localPath，文件会保存在这里。';
    get('page').textContent = total ? `${offset + 1}–${offset + entries.length} / ${total}` : '0 项';
    get('prev').disabled = !offset;
    get('next').disabled = offset + size >= total;
    get('files').setAttribute('aria-pressed', String(!history));
    get('history').setAttribute('aria-pressed', String(history));
    get('filter').hidden = history;
    get('cleanup').hidden = history || !!query;
    get('note').textContent = history ? '最近 1,000 次成功上传和下载，包含自选路径。'
      : query ? `匹配 ${total} 个文件。清空搜索后可预览整个目录的清理范围。`
      : '手动放入、已改动和未完成的文件会保留。';
  }
  for (const id of ['refresh', 'prev', 'next', 'files', 'history']) {
    get(id).onclick = () => {
      if (busy) return;
      if (id === 'prev') offset = Math.max(0, offset - size);
      if (id === 'next') offset += size;
      if (id === 'files' || id === 'history') { history = id === 'history'; offset = 0; }
      load().catch(fail);
    };
  }
  get('search').oninput = () => {
    clearTimeout(searchTimer);
    ++revision;
    offset = 0;
    clearPreview();
    get('cleanup').hidden = true;
    searchTimer = setTimeout(() => load().catch(fail), 220);
  };
  get('sort').onchange = () => { offset = 0; load().catch(fail); };
  get('age').oninput = get('capacity').oninput = clearPreview;
  async function cleanup(execute) {
    if (busy || history || get('search').value.trim() || (execute && !preview)) return;
    const form = get('cleanup');
    if (!form.reportValidity()) return;
    if (execute && !window.confirm(`永久删除预览中的 ${preview.candidates.length} 个本地文件？`)) return;
    const filters = {};
    if (get('age').value !== '') filters.maxAgeDays = get('age').valueAsNumber;
    if (get('capacity').value !== '') filters.maxTotalBytes = get('capacity').valueAsNumber * 1048576;
    if (!Object.keys(filters).length) { say('请填写保留天数或容量上限'); return; }
    const expectedPreview = execute ? preview.previewId : undefined;
    clearPreview();
    const current = ++revision;
    busy = true;
    for (const input of [...form.elements, get('search'), get('sort')]) input.disabled = true;
    try {
      const result = await post('/transfers/cleanup', {...filters, dryRun: !execute, expectedPreview});
      if (execute) {
        say(`已删除 ${result.deleted.length} 个文件，释放 ${formatBytes(result.freedBytes)}，跳过 ${result.skipped.length} 个文件`);
        await load();
      } else if (current === revision) {
        preview = result;
        get('preview-result').hidden = false;
        get('estimate').textContent = `可清理 ${result.candidates.length} 个文件 · ${formatBytes(result.reclaimableBytes)}，已保护 ${result.protectedCount} 个文件`;
        get('candidates').textContent = result.candidates.map(item => `${item.name}  ·  ${formatBytes(item.bytes)}`).join('\n');
      }
    } catch (error) { clearPreview(); fail(error); }
    finally {
      busy = false;
      for (const input of [...form.elements, get('search'), get('sort')]) input.disabled = false;
      get('delete').disabled = !preview?.candidates.length;
    }
  }
  get('cleanup').onsubmit = event => { event.preventDefault(); cleanup(false); };
  get('delete').onclick = () => cleanup(true);
  return load;
}
