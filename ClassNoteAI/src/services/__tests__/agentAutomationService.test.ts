import { describe, expect, it } from 'vitest';
import {
  collectAgentUiState,
  parseAgentKey,
  performAgentUiAction,
} from '../agentAutomationService';

describe('agentAutomationService', () => {
  it('collects stable renderer UI elements for the agent bridge', () => {
    document.body.innerHTML = `
      <main>
        <button data-agent-id="nav.settings">Settings</button>
        <input data-agent-id="search.box" aria-label="Search" value="CS" />
      </main>
    `;

    const state = collectAgentUiState(document);

    expect(state.schemaVersion).toBe(1);
    expect(state.source).toBe('renderer-dom');
    expect(state.elements.map((element) => element.id)).toEqual(
      expect.arrayContaining(['nav.settings', 'search.box']),
    );
    expect(state.elements.find((element) => element.id === 'search.box')?.value).toBe('CS');
  });

  it('clicks a target by data-agent-id', async () => {
    let clicked = false;
    document.body.innerHTML = '<button data-agent-id="nav.home">Home</button>';
    document.querySelector('button')?.addEventListener('click', () => {
      clicked = true;
    });

    const result = await performAgentUiAction({ actionId: 'a1', kind: 'click', target: 'nav.home' });

    expect(result.status).toBe('ok');
    expect(clicked).toBe(true);
  });

  it('types into inputs and dispatches change events', async () => {
    let changed = false;
    document.body.innerHTML = '<input data-agent-id="course.name" value="Old" />';
    document.querySelector('input')?.addEventListener('change', () => {
      changed = true;
    });

    const result = await performAgentUiAction({
      actionId: 'a2',
      kind: 'type',
      target: 'course.name',
      text: 'New',
      clear: true,
    });

    expect(result.status).toBe('ok');
    expect((document.querySelector('input') as HTMLInputElement).value).toBe('New');
    expect(changed).toBe(true);
  });

  it('picks a select option by its visible text and dispatches change', async () => {
    const seen: string[] = [];
    document.body.innerHTML = `
      <select data-agent-id="rec.cap">
        <option value="1 小時">1 小時</option>
        <option value="4 小時" selected>4 小時</option>
      </select>`;
    const select = document.querySelector('select') as HTMLSelectElement;
    select.addEventListener('change', () => seen.push(select.value));

    const result = await performAgentUiAction({
      actionId: 'a4',
      kind: 'type',
      target: 'rec.cap',
      text: '1 小時',
      clear: true,
    });

    expect(result.status).toBe('ok');
    expect(select.value).toBe('1 小時');
    expect(seen).toEqual(['1 小時']);
  });

  it('waits for text to appear in the document', async () => {
    setTimeout(() => {
      document.body.innerHTML = '<section>Ready</section>';
    }, 10);

    const result = await performAgentUiAction({
      actionId: 'a3',
      kind: 'wait-for',
      text: 'Ready',
      timeoutMs: 500,
    });

    expect(result.status).toBe('ok');
  });

  it('parses modifier combos for ui key', () => {
    expect(parseAgentKey('Enter')).toMatchObject({ key: 'Enter', metaKey: false, ctrlKey: false });
    expect(parseAgentKey('Meta+k')).toMatchObject({ key: 'k', metaKey: true, ctrlKey: false });
    expect(parseAgentKey('Cmd+Shift+P')).toMatchObject({ key: 'P', metaKey: true, shiftKey: true });
    expect(parseAgentKey('Ctrl+Alt+x')).toMatchObject({ key: 'x', ctrlKey: true, altKey: true });
    expect(parseAgentKey('+')).toMatchObject({ key: '+', metaKey: false });
    expect(parseAgentKey('Bogus+k')).toMatchObject({ key: 'Bogus+k', metaKey: false });
  });

  it('dispatches a key with modifiers to the focused element', async () => {
    document.body.innerHTML = '<main><button>Home</button></main>';
    const seen: Array<{ key: string; meta: boolean; type: string }> = [];
    const onKey = (e: KeyboardEvent) => seen.push({ key: e.key, meta: e.metaKey, type: e.type });
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);

    const result = await performAgentUiAction({ actionId: 'k1', kind: 'key', key: 'Meta+k' });

    window.removeEventListener('keydown', onKey);
    window.removeEventListener('keyup', onKey);
    expect(result.status).toBe('ok');
    expect(seen).toEqual([
      { key: 'k', meta: true, type: 'keydown' },
      { key: 'k', meta: true, type: 'keyup' },
    ]);
  });
});
