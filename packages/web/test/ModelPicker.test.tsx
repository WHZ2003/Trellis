import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelCatalog } from '@trellis/api';
import { ModelPicker, EffortPicker } from '../src/models/ModelPicker';
import { decodeChoice, effortOptions, encodeChoice, keepEffort } from '../src/models/options';
import { S } from '../src/strings';

afterEach(cleanup);

const catalog: ModelCatalog = {
  claude: {
    models: [
      { value: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { value: 'haiku', label: 'Haiku', efforts: [], defaultEffort: null },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], source: 'builtin',
  },
  codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'high'], source: 'cli' },
};
const opts = (el: HTMLElement) => Array.from((el as HTMLSelectElement).options).map((o) => [o.value, o.textContent]);

test('ModelPicker groups models by CLI, lists only the given CLIs and shows a legacy value as （自定义）', () => {
  const onChange = vi.fn();
  const { container, rerender } = render(<ModelPicker label="模型" catalog={catalog} vendors={['claude', 'codex']}
    value={{ vendor: 'claude', model: 'claude-opus-4-1' }} onChange={onChange} />);
  const groups = Array.from(container.querySelectorAll('optgroup'));
  expect(groups.map((g) => g.label)).toEqual(['Claude Code', 'Codex']);
  expect(Array.from(groups[0]!.querySelectorAll('option')).map((o) => [o.value, o.textContent])).toEqual([
    ['claude|', 'Claude Code 默认'], ['claude|opus', 'Opus'], ['claude|haiku', 'Haiku'], ['claude|claude-opus-4-1', 'claude-opus-4-1（自定义）'],
  ]);
  expect(Array.from(groups[1]!.querySelectorAll('option')).map((o) => o.value)).toEqual(['codex|', 'codex|gpt-5']);
  expect(groups[1]!.querySelector('option')!.textContent).toBe('Codex 默认');
  expect((screen.getByLabelText('模型') as HTMLSelectElement).value).toBe('claude|claude-opus-4-1');
  rerender(<ModelPicker label="模型" catalog={catalog} vendors={['codex']} value={{ vendor: 'codex', model: null }} onChange={onChange} allowUnset unsetLabel="不设" />);
  expect(Array.from(container.querySelectorAll('optgroup')).map((g) => g.label)).toEqual(['Codex']);
  expect(opts(screen.getByLabelText('模型'))[0]).toEqual(['', '不设']);
  rerender(<ModelPicker label="模型" catalog={null} vendors={['claude', 'codex']} value={{ vendor: 'claude', model: 'sonnet' }} onChange={onChange} />);
  expect(Array.from(container.querySelectorAll('option')).map((o) => o.value)).toEqual(['claude|', 'claude|sonnet', 'codex|']);
});

test('encode and decode the option values', () => {
  expect(encodeChoice({ vendor: null, model: null })).toBe('');
  expect(encodeChoice({ vendor: 'codex', model: 'gpt-5' })).toBe('codex|gpt-5');
  expect(encodeChoice({ vendor: 'claude', model: null })).toBe('claude|');
  expect(decodeChoice('')).toEqual({ vendor: null, model: null });
  expect(decodeChoice('codex|gpt-5')).toEqual({ vendor: 'codex', model: 'gpt-5' });
  expect(decodeChoice('claude|')).toEqual({ vendor: 'claude', model: null });
});

test('EffortPicker follows the chosen model; with no CLI chosen it offers only the default and is disabled', () => {
  const onChange = vi.fn();
  const { rerender } = render(<EffortPicker label="强度" catalog={catalog} vendor="claude" model="opus" value={null} onChange={onChange} />);
  expect(opts(screen.getByLabelText('强度')).map((o) => o[0])).toEqual(['', 'low', 'medium', 'high']);
  rerender(<EffortPicker label="强度" catalog={catalog} vendor="claude" model="haiku" value={null} onChange={onChange} />);
  expect(opts(screen.getByLabelText('强度')).map((o) => o[0])).toEqual(['']);
  rerender(<EffortPicker label="强度" catalog={catalog} vendor="claude" model={null} value="turbo" onChange={onChange} />);
  expect(opts(screen.getByLabelText('强度'))).toEqual([['', S.models.default], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['turbo', 'turbo（自定义）']]);
  expect((screen.getByLabelText('强度') as HTMLSelectElement).value).toBe('turbo');
  rerender(<EffortPicker label="强度" catalog={catalog} vendor={null} model={null} value={null} onChange={onChange} />);
  expect(opts(screen.getByLabelText('强度'))).toEqual([['', S.models.default]]);
  expect((screen.getByLabelText('强度') as HTMLSelectElement).disabled).toBe(true);
});

test('effortOptions and keepEffort', () => {
  expect(effortOptions(catalog, 'codex', 'gpt-5')).toEqual(['low', 'medium']);
  expect(effortOptions(catalog, 'codex', 'legacy-model')).toEqual(['low', 'medium', 'high']); // a model the catalog does not know
  expect(effortOptions(null, 'codex', null)).toEqual([]);
  expect(effortOptions(catalog, null, null)).toEqual([]);
  expect(keepEffort(catalog, 'claude', 'haiku', 'high')).toBeNull();
  expect(keepEffort(catalog, 'claude', 'opus', 'high')).toBe('high');
  expect(keepEffort(null, 'claude', 'haiku', 'high')).toBe('high'); // unknown catalog: leave it
  expect(keepEffort(catalog, 'claude', 'opus', null)).toBeNull();
});

test('noGroupDefault hides the CLI default option', () => {
  render(<ModelPicker label="模型" catalog={catalog} vendors={['codex']} value={{ vendor: null, model: null }} onChange={vi.fn()} allowUnset unsetLabel="不设" noGroupDefault />);
  expect(opts(screen.getByLabelText('模型'))).toEqual([['', '不设'], ['codex|gpt-5', 'GPT-5']]);
});

test('EffortPicker shows unsetLabel for the empty option', () => {
  render(<EffortPicker label="强度" catalog={catalog} vendor="codex" model="gpt-5" value={null} onChange={vi.fn()} unsetLabel="按卡" />);
  expect(opts(screen.getByLabelText('强度'))[0]).toEqual(['', '按卡']);
});
