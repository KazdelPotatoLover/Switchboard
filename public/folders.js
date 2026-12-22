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
    controls.classList.remove('folder-review');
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

  async function request(load, render, write = false, retrySelection) {
    const current = ++generation;
    controls.disabled = true;
    saving = cancel.disabled = write;
    status.className = 'small muted';
    status.textContent = retrySelection ? '正在接入项目并检查服务端工具…' : write ? '正在更新本机记录…' : '正在检查…';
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
      if (retrySelection && error.code === 'LOCAL_SETUP_INCOMPLETE') {
        status.append(button('重新预览', '重新预览', () => inspect(retrySelection), 'secondary compact-btn'));
      }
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

  function setupReview(data, selection) {
    const creating = data.action === 'create_project';
    controls.classList.add('folder-review');
    const body = { confirmation_id: data.confirmation_id, request_id: newRequestId() };
    let bridgeToggle;
    if (data.bridge && !data.bridge.conflict) {
      bridgeToggle = document.createElement('input');
      bridgeToggle.type = 'checkbox';
      bridgeToggle.checked = true;
      bridgeToggle.setAttribute('aria-label', '启用本机 Codex 桥接');
      const label = el('label', 'bridge-option');
      label.append(bridgeToggle, el('span', '', '启用本机 Codex 桥接（受管配置，保留现有 MCP）'));
      preview.append(label);
      if (data.bridge.files?.length) preview.append(el('p', 'small muted', '桥接将补充：' + data.bridge.files.join('、')));
    } else if (data.bridge?.conflict) {
      preview.append(el('p', 'dialog-warning', '发现已有 Codex 配置冲突。默认只接入 Switchboard，不覆盖现有客户端配置。'));
    }
    const name = el('input');
    if (creating) {
      const label = el('label', 'folder-name', '项目名称');
      name.value = data.title;
      name.maxLength = 200;
      name.required = true;
      name.autocomplete = 'off';
      name.addEventListener('input', () => name.setCustomValidity(''));
      label.append(name);
      preview.append(label);
    }
    if (data.files.length) {
      const files = el('ul', 'folder-files');
      for (const file of data.files) files.append(el('li', '', file));
      preview.append(el('strong', 'small', '确认后将写入'), files);
    } else preview.append(el('p', 'small muted', '配置文件已写入，仅继续核验和保存最近记录。'));
    const action = creating ? '接入此文件夹'
      : data.action === 'associate_existing' ? '确认关联并打开'
        : data.action === 'open_existing' ? '打开已有项目' : '继续接入';
    const submit = button(action, action, () => {
      if (creating) {
        const value = name.value.trim();
        if (!value || /[\\/\p{Cc}\p{Cf}]/u.test(value)) {
          name.setCustomValidity('请填写项目名称，不能包含路径分隔符或控制字符。');
          name.reportValidity();
          return;
        }
        body.title = value;
      }
      if (bridgeToggle?.checked) body.bridge = true;
      request(() => api(projects + 'open', body), result => {
        close();
        onOpen(result.project_id);
      }, true, selection);
    }, 'primary');
    const actions = el('div', 'folder-actions');
    actions.append(button('重新选择', '重新选择', clearPreview), submit);
    preview.append(actions);
    dialog.scrollTop = 0;
  }

  function inspect(selection) {
    clearPreview();
    if (!selection.path) path.value = '';
    request(() => api(projects + 'inspect', selection), data => {
      preview.hidden = false;
      preview.append(el('h3', '', data.action === 'create_project' ? '接入 Git 文件夹' : data.title ?? data.name));
      if (data.kind === 'git') {
        const location = data.relative_path === '.' ? data.name : data.relative_path ?? data.name;
        preview.append(el('p', '', [location, data.detached ? '分离 HEAD' : data.branch, data.remote].filter(Boolean).join(' · ')));
      }
      preview.append(el('p', '', data.guidance));
      if (data.git_root) preview.append(button('选择 Git 根目录', '选择 Git 根目录', () => inspect({ folder_id: data.git_root.folder_id })));
      if (data.action === 'create_project' || data.action === 'resume_project' || data.bridge) {
        setupReview(data, selection);
      } else if (data.confirmation_id) {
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
