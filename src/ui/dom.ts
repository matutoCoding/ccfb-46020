// 轻量 DOM 构建与通用 UI 组件（无第三方框架）

export type Child = Node | string | null | undefined | false;

/** hyperscript：h('div.cls#id', {onClick}, children) */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> | null = null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class' || k === 'className') el.className = String(v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v as CSSStyleDeclaration);
      else if (k === 'dataset' && typeof v === 'object') Object.assign(el.dataset, v as Record<string, string>);
      else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      } else if (k === 'html') el.innerHTML = String(v);
      else if (k === 'value') (el as HTMLInputElement).value = String(v);
      else if (k === 'checked') (el as HTMLInputElement).checked = Boolean(v);
      else if (k === 'disabled') (el as HTMLButtonElement).disabled = Boolean(v);
      else if (k === 'placeholder') el.setAttribute('placeholder', String(v));
      else if (k === 'title') el.title = String(v);
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

export function clear(node: HTMLElement): void { node.innerHTML = ''; }

export function fmtNum(v: number, digits = 1): string {
  if (!isFinite(v)) return '—';
  return v.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// ---------------- Toast ----------------

let toastHost: HTMLDivElement | null = null;
function ensureToastHost(): HTMLDivElement {
  if (!toastHost) {
    toastHost = h('div', { class: 'toast-host' });
    document.body.appendChild(toastHost);
  }
  return toastHost;
}

export function toast(message: string, kind: 'info' | 'success' | 'error' | 'warn' = 'info', timeout = 3200): void {
  const icon = kind === 'success' ? '✓' : kind === 'error' ? '✕' : kind === 'warn' ? '!' : 'ℹ';
  const t = h('div', { class: `toast toast-${kind}` },
    h('span', { class: 'toast-icon' }, icon),
    h('span', { class: 'toast-msg' }, message),
  );
  ensureToastHost().appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 300);
  }, timeout);
}

// ---------------- 模态框 ----------------

export function modal(opts: { title: string; body: HTMLElement | string; actions?: { label: string; kind?: string; onClick?: (close: () => void) => void }[]; width?: number }): () => void {
  const overlay = h('div', { class: 'modal-overlay' });
  const dialog = h('div', { class: 'modal-dialog', style: { width: `${opts.width ?? 480}px` } },
    h('div', { class: 'modal-head' },
      h('h3', null, opts.title),
      h('button', { class: 'icon-btn', title: '关闭', onClick: () => close() }, '✕'),
    ),
    h('div', { class: 'modal-body' }, typeof opts.body === 'string' ? h('div', { html: opts.body }) : opts.body),
  );
  const foot = h('div', { class: 'modal-foot' });
  const close = () => { overlay.classList.remove('show'); setTimeout(() => overlay.remove(), 200); };
  (opts.actions ?? [{ label: '关闭', onClick: (c) => c() }]).forEach((a) => {
    foot.appendChild(h('button', {
      class: `btn ${a.kind === 'primary' ? 'btn-primary' : a.kind === 'danger' ? 'btn-danger' : 'btn-ghost'}`,
      onClick: () => a.onClick?.(close),
    }, a.label));
  });
  if (opts.actions) dialog.appendChild(foot);
  overlay.appendChild(dialog);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
  return close;
}

// ---------------- 表单控件 ----------------

export function sliderRow(label: string, value: number, min: number, max: number, step: number, onInput: (v: number) => void, unit = ''): HTMLElement {
  const fmt = (v: number) => (Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : String(Math.round(v * 100) / 100));
  const val = h('span', { class: 'slider-val' }, `${fmt(value)}${unit}`);
  const input = h('input', {
    type: 'range', min: String(min), max: String(max), step: String(step), value: String(value),
    onInput: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      val.textContent = `${fmt(v)}${unit}`;
      onInput(v);
    },
  }) as HTMLInputElement;
  return h('label', { class: 'field slider-field' },
    h('span', { class: 'field-label' }, label, val),
    input,
  );
}

export function selectRow<T extends string>(label: string, options: { value: T; label: string }[], value: T, onChange: (v: T) => void): HTMLElement {
  const sel = h('select', { class: 'input', onChange: (e: Event) => onChange((e.target as HTMLSelectElement).value as T) }) as HTMLSelectElement;
  for (const o of options) {
    const op = h('option', { value: o.value }, o.label) as HTMLOptionElement;
    if (o.value === value) op.selected = true;
    sel.appendChild(op);
  }
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), sel);
}

export function textField(label: string, value: string, placeholder = '', onInput?: (v: string) => void): HTMLElement {
  const input = h('input', {
    class: 'input', type: 'text', value, placeholder,
    onInput: (e: Event) => onInput?.((e.target as HTMLInputElement).value),
  }) as HTMLInputElement;
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input);
}

export function statCard(label: string, value: string, sub = '', accent = ''): HTMLElement {
  return h('div', { class: `stat-card ${accent}` },
    h('div', { class: 'stat-label' }, label),
    h('div', { class: 'stat-value' }, value),
    sub ? h('div', { class: 'stat-sub' }, sub) : null,
  );
}

export function badge(text: string, kind = ''): HTMLElement {
  return h('span', { class: `badge ${kind}` }, text);
}

/** 内联 SVG 图标（24x24，stroke=currentColor） */
export function icon(name: string, size = 18): SVGSVGElement {
  const paths: Record<string, string> = {
    plots: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M17.5 14v7M14 17.5h7"/>',
    import: '<path d="M12 16V4m0 0L7 9m5-5l5 5"/><path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3"/>',
    ground: '<path d="M3 18l5-7 4 5 3-4 6 6z"/><path d="M3 21h18"/>',
    segment: '<path d="M12 3v8"/><circle cx="12" cy="13" r="3"/><path d="M12 16v5M8 21h8"/><path d="M5 8l3 2M19 8l-3 2"/>',
    trees: '<path d="M12 21v-7"/><path d="M12 4l5 7h-3l4 6H6l4-6H7z"/>',
    export: '<path d="M12 4v12m0 0l-5-5m5 5l5-5"/><path d="M4 20h16"/>',
    locate: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    reset: '<path d="M3 12a9 9 0 109-9 9 9 0 00-7 3.3M3 4v4h4"/>',
    merge: '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v6a3 3 0 003 3h6"/>',
    split: '<path d="M12 3v18"/><path d="M5 8l4-4M19 8l-4-4"/><path d="M5 16l4 4M19 16l-4 4"/>',
    play: '<path d="M7 4l13 8-13 8z"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3m-8 0l1 13h8l1-13"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
    check: '<path d="M4 12l5 5L20 6"/>',
    warn: '<path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = paths[name] ?? '';
  return svg;
}
