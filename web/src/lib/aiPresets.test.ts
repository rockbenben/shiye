import { describe, expect, it } from 'vitest';
import type { CatalogEndpoint, CatalogProvider } from '../vendor/providerCatalog.generated.js';
import { AI_PRESETS, buildAiPresets, endpointResourcesFor, findSavedPresetEndpoint, modelSuggestionsFor, visibleAiPresets } from './aiPresets.js';

const endpoint = (name: string, docs?: string): CatalogEndpoint => {
  const baseUrl = `https://${name}.example.test/v1`;
  return { label: name, baseUrl, url: `${baseUrl}/chat/completions`, ...(docs ? { docs } : {}) };
};
const provider = (key: string, overrides: Partial<CatalogProvider> = {}): CatalogProvider => ({
  key, label: key, category: 'llm', protocol: 'openai', canDisableThinking: true, directBlocked: false,
  defaultModel: 'fixture-model', models: [{ id: 'fixture-model', name: 'Fixture' }],
  endpoints: [endpoint(key)],
  ...overrides,
});

describe('师爷预置投影', () => {
  it('把可用的 Google 兼容预置放在前面，按目录提供的默认模型，而不是写死型号', () => {
    const other = provider('other');
    const google = provider('gemini-openai', {
      defaultModel: 'fixture-google-new', models: [{ id: 'fixture-google-new', name: 'Fixture Google' }],
    });
    expect(buildAiPresets([other, google]).map(p => [p.providerKey, p.model])).toEqual([
      ['gemini-openai', 'fixture-google-new'], ['other', 'fixture-model'],
    ]);
  });

  it('Google 兼容行缺失、不可用或只有原生协议，不影响其他厂商', () => {
    const other = provider('other');
    const fallback = buildAiPresets([other]);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.providerKey).toBe('other');
    for (const bad of [provider('gemini-openai', { endpoints: [] }), provider('gemini-openai', { protocol: 'gemini' })]) {
      expect(buildAiPresets([bad, other])).toEqual(fallback);
    }
    expect(buildAiPresets([provider('native', { protocol: 'anthropic' }), other])).toEqual(fallback);
  });

  it('地区变体只显示首选；独立产品各立记录；本机预置不替用户猜模型', () => {
    const localA = { label: '本机 A', url: 'http://localhost:8080/v1/chat/completions', baseUrl: 'http://localhost:8080/v1', docs: 'https://local.example.test/a' };
    const localB = { label: '本机 B', url: 'http://127.0.0.1:9000/v1/chat/completions', baseUrl: 'http://127.0.0.1:9000/v1', docs: 'https://local.example.test/b' };
    const picked = buildAiPresets([
      provider('one', { endpoints: [endpoint('first'), endpoint('second')] }),
      provider('llm', { keyOptional: true, models: [], endpoints: [localA, localB] }),
    ]);
    expect(picked.map(p => [p.providerKey, p.model, p.group])).toEqual([
      ['one', 'fixture-model', 'cloud'],
      [`custom:${localA.url}`, '', 'local'],
      [`custom:${localB.url}`, '', 'local'],
    ]);
    expect(picked[1]?.keyOptional).toBe(true);
  });

  it('保留目前已选的隐藏套餐，不会把其他套餐暴露出来', () => {
    const one = AI_PRESETS.find(p => p.hidden)!;
    expect(visibleAiPresets(false)).not.toContain(one);
    expect(visibleAiPresets(true)).toContain(one);
    expect(visibleAiPresets(false, one.url).filter(p => p.hidden)).toEqual([one]);
  });
});

describe('师爷旧设置', () => {
  it('选择现在的 OpenCode Go 预置时保留保存过的旧地址、模型和密钥', () => {
    const preset = AI_PRESETS.find(p => p.providerKey === 'opencodeGo')!;
    const legacy = 'https://opencode.ai/zen/go/v1';
    const rec = { baseUrl: legacy, model: 'mimo-v2.6-flash', key: 'fixture-key' };
    expect(findSavedPresetEndpoint({ opencodeGo: rec }, preset)).toEqual({ id: 'opencodeGo', rec });
    expect(findSavedPresetEndpoint({ 'custom:legacy-go': rec }, preset)).toEqual({ id: 'custom:legacy-go', rec });
    expect(modelSuggestionsFor(legacy)).toEqual(modelSuggestionsFor(preset.base));
    expect(endpointResourcesFor(legacy)).toBeDefined();
    expect(findSavedPresetEndpoint({ opencodeGo: { ...rec, baseUrl: 'https://opencode.ai/zen/v1' } }, preset)).toBeUndefined();
  });
});

import { PROVIDER_CATALOG } from '../vendor/providerCatalog.generated.js';

it('uses the selected endpoint credentials rather than the default region', () => {
  const provider = PROVIDER_CATALOG.find(p => p.protocol === 'openai' && p.endpoints.some(e => e.apiKeyUrl))!;
  const endpoint = provider.endpoints.find(e => e.apiKeyUrl)!;
  expect(endpointResourcesFor(endpoint.baseUrl)?.apiKeyUrl).toBe(endpoint.apiKeyUrl);
});
