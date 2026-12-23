import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useEffect } from 'react';

const UI_ACTION_EVENT = 'agent-bridge-ui-action';
const UPDATE_COMMAND = 'agent_bridge_update_ui_state';
const COMPLETE_COMMAND = 'agent_bridge_complete_ui_action';
const INTERACTIVE_SELECTOR = [
  '[data-agent-id]',
  'button',
  'input',
  'textarea',
  'select',
  'a[href]',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[contenteditable="true"]',
].join(',');

type AgentBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type AgentUiElement = {
  id: string;
  role: string;
  tag: string;
  text: string;
  label: string | null;
  enabled: boolean;
  visible: boolean;
  bounds: AgentBounds;
  selector: string;
  value?: string;
  attributes: Record<string, string>;
};

export type AgentUiState = {
  schemaVersion: 1;
  type: 'ui_tree';
  source: 'renderer-dom';
  capturedAt: string;
  location: {
    path: string;
    search: string;
    hash: string;
  };
  title: string;
  viewport: {
    width: number;
    height: number;
    devicePixelRatio: number;
  };
  focus: {
    id: string | null;
    text: string;
    tag: string | null;
  };
  elements: AgentUiElement[];
  tree: {
    role: 'application';
    label: string;
    children: AgentUiElement[];
  };
};

type AgentUiAction = {
  actionId: string;
  kind: 'click' | 'type' | 'key' | 'navigate' | 'wait-for' | 'query';
  target?: string;
  selector?: string;
  text?: string;
  path?: string;
  key?: string;
  clear?: boolean;
  timeoutMs?: number;
};

type AgentUiQueryMatch = {
  tag: string;
  className: string;
  text: string;
  html: string;
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number };
};

type AgentActionResult = {
  status: 'ok' | 'failed' | 'timeout';
  message?: string;
  state?: AgentUiState;
  matches?: AgentUiQueryMatch[];
  matchCount?: number;
};

const autoIds = new WeakMap<Element, string>();
let autoIdSeq = 0;

export function collectAgentUiState(doc: Document = document): AgentUiState {
  const elements = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR))
    .filter((element) => element instanceof HTMLElement)
    .map((element, index) => describeElement(element as HTMLElement, index));
  const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const activeId = active ? getAgentId(active, 0) : null;

  return {
    schemaVersion: 1,
    type: 'ui_tree',
    source: 'renderer-dom',
    capturedAt: new Date().toISOString(),
    location: {
      path: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
    },
    title: doc.title,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
    },
    focus: {
      id: activeId,
      text: active ? normalizeText(active.innerText || active.textContent || '') : '',
      tag: active?.tagName.toLowerCase() ?? null,
    },
    elements,
    tree: {
      role: 'application',
      label: doc.title || 'ClassNoteAI',
      children: elements,
    },
  };
}

export async function performAgentUiAction(action: AgentUiAction, doc: Document = document): Promise<AgentActionResult> {
  try {
    if (action.kind === 'navigate') {
      const path = action.path || action.text;
      if (!path) {
        return failed('navigate requires --path');
      }
      window.history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
      return ok(doc);
    }

    if (action.kind === 'wait-for') {
      return waitForAction(action, doc);
    }

    if (action.kind === 'query') {
      return queryAction(action, doc);
    }

    if (action.kind === 'key') {
      const key = action.key || action.text;
      if (!key) {
        return failed('key requires --key');
      }
      dispatchKeyboard(key, doc.activeElement || doc.body);
      return ok(doc);
    }

    const target = findTarget(action, doc);
    if (!target) {
      return failed(`target not found: ${action.target || action.selector || ''}`);
    }

    if (action.kind === 'click') {
      if (isDisabled(target as HTMLElement)) {
        return failed(`target is disabled: ${action.target || action.selector || ''}`);
      }
      (target as HTMLElement).click();
      return ok(doc);
    }

    if (action.kind === 'type') {
      if (action.text == null) {
        return failed('type requires --text');
      }
      setElementText(target as HTMLElement, action.text, Boolean(action.clear));
      return ok(doc);
    }

    return failed(`unsupported action: ${action.kind}`);
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

export function useAgentAutomationBridge() {
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    let mutationObserver: MutationObserver | undefined;
    let updateTimer: number | undefined;

    const updateState = () => {
      if (disposed) return;
      window.clearTimeout(updateTimer);
      updateTimer = window.setTimeout(() => {
        void invoke(UPDATE_COMMAND, { state: collectAgentUiState() }).catch(() => {
          // Bridge commands only exist in the desktop runtime and only matter
          // when the opt-in agent bridge is active.
        });
      }, 80);
    };

    void listen<AgentUiAction>(UI_ACTION_EVENT, async (event) => {
      const action = event.payload;
      const result = await performAgentUiAction(action);
      const actionId = action?.actionId;
      if (!actionId) return;
      await invoke(COMPLETE_COMMAND, {
        actionId,
        result,
      }).catch(() => undefined);
      updateState();
    }).then((dispose) => {
      // StrictMode unmounts before `listen` resolves; a listener left behind
      // would run every UI action twice.
      if (disposed) dispose();
      else unlisten = dispose;
    }).catch(() => undefined);

    updateState();
    mutationObserver = new MutationObserver(updateState);
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'disabled', 'aria-label', 'data-agent-id'],
    });
    window.addEventListener('popstate', updateState);
    window.addEventListener('focusin', updateState);
    window.addEventListener('resize', updateState);

    return () => {
      disposed = true;
      window.clearTimeout(updateTimer);
      mutationObserver?.disconnect();
      window.removeEventListener('popstate', updateState);
      window.removeEventListener('focusin', updateState);
      window.removeEventListener('resize', updateState);
      unlisten?.();
    };
  }, []);
}

function describeElement(element: HTMLElement, index: number): AgentUiElement {
  const rect = element.getBoundingClientRect();
  const text = normalizeText(element.innerText || element.textContent || '');
  const value = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    ? (element.type === 'password' ? '' : element.value)
    : undefined;
  const label = element.getAttribute('aria-label') || element.getAttribute('title') || value || text || null;
  const id = getAgentId(element, index);

  return {
    id,
    role: element.getAttribute('role') || inferRole(element),
    tag: element.tagName.toLowerCase(),
    text,
    label,
    enabled: !isDisabled(element),
    visible: isVisible(element),
    bounds: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    selector: selectorFor(element, id),
    ...(value !== undefined ? { value } : {}),
    attributes: {
      ...(element.id ? { id: element.id } : {}),
      ...(element.getAttribute('data-agent-id') ? { agentId: element.getAttribute('data-agent-id') || '' } : {}),
      ...(element.getAttribute('aria-label') ? { ariaLabel: element.getAttribute('aria-label') || '' } : {}),
      ...(element.getAttribute('type') ? { type: element.getAttribute('type') || '' } : {}),
    },
  };
}

function getAgentId(element: Element, index: number): string {
  const explicit = element.getAttribute('data-agent-id');
  if (explicit) return explicit;
  const existing = autoIds.get(element);
  if (existing) return existing;
  const tag = element.tagName.toLowerCase();
  const label = normalizeText(
    element.getAttribute('aria-label')
    || element.getAttribute('title')
    || element.textContent
    || '',
  ).slice(0, 32).replace(/[^a-z0-9]+/giu, '-').replace(/^-|-$/gu, '').toLowerCase();
  // Number from a counter, not from the element's position in this snapshot:
  // ids are remembered per element, so a button that appears later could be
  // handed a position another live element already owns. Two different
  // buttons then shared one id and `ui click --target` hit the wrong one
  // (labels are stripped to ASCII, so Chinese-labelled buttons collide often).
  void index;
  autoIdSeq += 1;
  const id = `auto:${tag}:${autoIdSeq}${label ? `:${label}` : ''}`;
  autoIds.set(element, id);
  element.setAttribute('data-agent-auto-id', id);
  return id;
}

function selectorFor(element: Element, id: string): string {
  const explicit = element.getAttribute('data-agent-id');
  if (explicit) return `[data-agent-id="${cssEscape(explicit)}"]`;
  if (element.id) return `#${cssEscape(element.id)}`;
  return `[data-agent-auto-id="${cssEscape(id)}"]`;
}

function findTarget(action: AgentUiAction, doc: Document): Element | null {
  if (action.selector) {
    try {
      return doc.querySelector(action.selector);
    } catch {
      return null;
    }
  }
  if (!action.target) return null;
  const explicit = doc.querySelector(`[data-agent-id="${cssEscape(action.target)}"]`);
  if (explicit) return explicit;
  return collectAgentUiState(doc).elements.find((element) => element.id === action.target)
    ? Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).find((element, index) => getAgentId(element, index) === action.target) || null
    : null;
}

function setElementText(element: HTMLElement, text: string, clear: boolean) {
  element.focus();
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const nextValue = clear ? text : `${element.value}${text}`;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
    if (setter) {
      setter.call(element, nextValue);
    } else {
      element.value = nextValue;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  if (element instanceof HTMLSelectElement) {
    // 下拉選單：用選項的值或顯示文字來選，讓 React 的 onChange 收得到。
    const wanted = text.trim();
    const option = Array.from(element.options).find(
      (o) => o.value === wanted || (o.textContent ?? '').trim() === wanted,
    );
    if (!option) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(element, option.value);
    } else {
      element.value = option.value;
    }
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  if (element.isContentEditable) {
    if (clear) element.textContent = '';
    document.execCommand?.('insertText', false, text);
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
}

async function waitForAction(action: AgentUiAction, doc: Document): Promise<AgentActionResult> {
  const timeoutMs = Math.max(1, action.timeoutMs || 5000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (action.target && findTarget(action, doc)) return ok(doc);
    if (action.selector && findTarget(action, doc)) return ok(doc);
    if (action.text && normalizeText(doc.body.innerText || doc.body.textContent || '').includes(action.text)) {
      return ok(doc);
    }
    await new Promise((resolve) => window.setTimeout(resolve, 80));
  }
  return { status: 'timeout', message: 'wait-for timed out', state: collectAgentUiState(doc) };
}

/**
 * 把 `Meta+k`、`Ctrl+Shift+P` 這類寫法拆成按鍵與修飾鍵。
 * 沒有 `+` 的（`Enter`、`Escape`、單一個 `+`）原樣當按鍵；修飾鍵名稱不認得時
 * 也整串原樣當按鍵。`Cmd`／`Command` 等同 `Meta`，`Option` 等同 `Alt`，
 * `Control` 等同 `Ctrl`。
 */
export function parseAgentKey(spec: string): {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
} {
  const plain = { key: spec, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  const parts = spec.split('+');
  if (parts.length < 2 || parts.some((part) => part === '')) {
    return plain;
  }
  const init = { ...plain, key: parts[parts.length - 1] };
  for (const mod of parts.slice(0, -1)) {
    const m = mod.trim().toLowerCase();
    if (m === 'meta' || m === 'cmd' || m === 'command') init.metaKey = true;
    else if (m === 'ctrl' || m === 'control') init.ctrlKey = true;
    else if (m === 'shift') init.shiftKey = true;
    else if (m === 'alt' || m === 'option') init.altKey = true;
    else return plain;
  }
  return init;
}

function dispatchKeyboard(key: string, target: Element) {
  const init = { ...parseAgentKey(key), bubbles: true, cancelable: true };
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
}

function ok(doc: Document): AgentActionResult {
  return { status: 'ok', state: collectAgentUiState(doc) };
}

function failed(message: string): AgentActionResult {
  return { status: 'failed', message };
}

function inferRole(element: HTMLElement): string {
  const tag = element.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'input' || tag === 'textarea') return 'textbox';
  if (tag === 'select') return 'combobox';
  return 'generic';
}

function isDisabled(element: HTMLElement): boolean {
  return Boolean((element as HTMLButtonElement | HTMLInputElement).disabled || element.getAttribute('aria-disabled') === 'true');
}

function isVisible(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && CSS.escape) {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/gu, '\\$&');
}

const QUERY_MATCH_LIMIT = 40;
const QUERY_TEXT_LIMIT = 4000;
const QUERY_HTML_LIMIT = 1500;

/**
 * Read-only DOM query for agents: returns text / markup of every element
 * matching a CSS selector, so non-interactive content (subtitles, notes,
 * status text, CSS classes) can be asserted without a screenshot.
 */
function queryAction(action: AgentUiAction, doc: Document): AgentActionResult {
  if (!action.selector) {
    return failed('query requires --selector');
  }
  let nodes: Element[];
  try {
    nodes = Array.from(doc.querySelectorAll(action.selector));
  } catch {
    return failed(`invalid selector: ${action.selector}`);
  }
  const matches = nodes.slice(0, QUERY_MATCH_LIMIT).map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      tag: node.tagName.toLowerCase(),
      className: typeof node.className === 'string' ? node.className : '',
      text: normalizeText((node as HTMLElement).innerText || node.textContent || '').slice(0, QUERY_TEXT_LIMIT),
      html: node.outerHTML.slice(0, QUERY_HTML_LIMIT),
      visible: node instanceof HTMLElement ? isVisible(node) : rect.width > 0 && rect.height > 0,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  });
  return { status: 'ok', matches, matchCount: nodes.length };
}
