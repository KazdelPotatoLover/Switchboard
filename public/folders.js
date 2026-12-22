// Only the server resolves WSL paths. Directory and confirmation IDs stay in
// this dialog and are discarded on cancellation, logout or navigation.
export function createFolderPicker({ api, el, newRequestId, onOpen }) {
  const get = id => document.getElementById(id);
  const dialog = get('folder-dialog');
  const controls = get('folder-controls');
  const crumbs = get('folder-crumbs');
  const list = get('folder-list');
  const recent = get('folder-recent');
  const preview = get('folder-preview');
  const status = get('folder-status');
  const path = get('folder-path');
  const cancel = get('close-folder');
  const projects = '/api/v1/local/projects/';
  let generation = 0;
  let saving = false;

  function clearPreview() {
    preview.hidden = true;
    preview.replaceChildren();
  }
  function clear() {
    generation++;
    saving = controls.disabled = cancel.disabled = false;
    path.value = '';
    for (const box of [crumbs, list, recent, status]) box.replaceChildren();
    clearPreview();
  }
  function close() {
    dialog.close();
    clear();
  }
  cancel.addEventListener('click', close);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!saving) close();
  });
  path.addEventListener('input', clearPreview);
  get('folder-manual').addEventListener('submit', event => {
    event.preventDefault();
    inspect({ path: path.value });
  });

  function button(text, label, action, style = 'ghost compact-btn') {
    const node = el('button', style, text);
    node.type = 'button';
    node.setAttribute('aria-label', label);
    node.addEventListener('click', action);
    return node;
  }

  async function request(load, render, write = false) {
    const current = ++generation;
    controls.disabled = true;
    saving = cancel.disabled = write;
    status.className = 'small muted';
    status.textContent = write ? '正在更新本机记录…' : '正在检查…';
    try {
      const result = await load();
      if (!dialog.open || current !== generation) return;
      status.textContent = '';
      render(result);
    } catch (error) {
      if (!dialog.open || current !== generation) return;
      status.className = 'dialog-error';
      status.textContent = error.message;
      if (error.status === 409 || error.status === 403) clearPreview();
    } finally {
      if (current === generation) saving = controls.disabled = cancel.disabled = false;
    }
  }

  function showRecent(data) {
    recent.replaceChildren();
    if (!data) {
      recent.append(el('p', 'small muted', '当前仅可预览。打开已有项目需要启用本机私有索引并配置项目授权。'));
      return;
    }
    recent.append(el('h3', '', '最近项目'));
    if (!data.projects.length) recent.append(el('span', 'small muted', '暂无最近项目'));
    for (const row of data.projects) {
      const line = el('div', 'folder-row');
      const name = row.relative_path === '.' ? row.name : row.relative_path;
      line.append(button(name, '查看最近项目 ' + name, () => inspect({ recent_id: row.project_id })),
        button('移除', '从最近列表移除 ' + name, () => {
          clearPreview();
          request(async () => {
            await api(projects + 'recent/' + row.project_id, undefined, 'DELETE');
            return api(projects + 'recent');
          }, showRecent, true);
        }));
      recent.append(line);
    }
  }

  function browse(query) {
    clearPreview();
    path.value = '';
    request(() => api('/api/v1/local/folders?' + new URLSearchParams(query)), data => showList(data, !!query.cursor));
  }
  function showList(data, append = false) {
    crumbs.replaceChildren();
    for (const item of data.breadcrumbs) {
      if (crumbs.childElementCount) crumbs.append(' / ');
      crumbs.append(button(item.name, '进入 ' + item.name, () => browse({ parent_id: item.folder_id })));
    }
    const current = data.breadcrumbs.at(-1);
    crumbs.append(button('预览当前目录', '预览当前目录', () => inspect({ folder_id: current.folder_id })));
    if (!append) list.replaceChildren();
    else list.querySelector('.folder-more')?.remove();
    for (const item of data.folders) {
      const row = el('div', 'folder-row');
      row.append(button(item.name + '  ›', '进入 ' + item.name, () => browse({ parent_id: item.folder_id })),
        el('span', 'small muted', item.git ? 'Git 仓库' : '文件夹'),
        button('预览', '预览 ' + item.name, () => inspect({ folder_id: item.folder_id }), 'secondary compact-btn'));
      list.append(row);
    }
    if (data.next_cursor) list.append(button('加载更多', '加载更多', () => browse({ cursor: data.next_cursor }), 'folder-more ghost'));
    if (!list.childElementCount) list.append(el('p', 'small muted', '没有可浏览的子目录。'));
  }

  function inspect(selection) {
    clearPreview();
    if (!selection.path) path.value = '';
    request(() => api(projects + 'inspect', selection), data => {
      preview.hidden = false;
      preview.append(el('h3', '', data.title ?? data.name));
      if (data.kind === 'git') {
        const location = data.relative_path === '.' ? data.name : data.relative_path ?? data.name;
        preview.append(el('p', '', [location, data.detached ? '分离 HEAD' : data.branch, data.remote].filter(Boolean).join(' · ')));
      }
      preview.append(el('p', '', data.guidance));
      if (data.git_root) preview.append(button('选择 Git 根目录', '选择 Git 根目录', () => inspect({ folder_id: data.git_root.folder_id })));
      if (data.confirmation_id) {
        preview.append(el('p', 'small muted', '已有本机连接 · 项目 ID ' + data.project_id));
        const title = data.action === 'associate_existing' ? '确认关联并打开' : '打开已有项目';
        const body = { confirmation_id: data.confirmation_id, request_id: newRequestId() };
        preview.append(button(title, title, () => request(() => api(projects + 'open', body), result => {
          close();
          onOpen(result.project_id);
        }, true), 'primary full-btn'));
      }
      preview.scrollIntoView({ block: 'nearest' });
    });
  }

  return {
    close,
    show(session) {
      clear();
      dialog.showModal();
      request(() => Promise.all([api('/api/v1/local/folders'), session.recent ? api(projects + 'recent') : null]),
        ([data, history]) => { showList(data); showRecent(history); });
    },
  };
}
