import { describe, expect, it } from 'vitest';
import { reconcileThinking, resolveThinkingSpec } from './aiThinking.js';

describe('aiThinking：按厂商目录解析思考强度与载荷', () => {
  it('ignores JSON key order when identifying an existing exact wire setting', () => {
    const old = { reasoning_effort: 'high', thinking: { type: 'enabled' } };
    expect(reconcileThinking('https://api.deepseek.com/chat/completions', 'deepseek-flash', 'medium', false, old))
      .toEqual({ thinking: 'high', thinkingParams: { thinking: { type: 'enabled' }, reasoning_effort: 'high' } });
  });

  it('resolves a host-only official URL even if it contains uppercase scheme and hostname', () => {
    const config = reconcileThinking('HTTPS://API.OPENAI.COM/', 'gpt-6.2-sol', 'off');
    expect(config).toEqual({ thinking: 'low', thinkingParams: { reasoning_effort: 'low' } });
  });

  it('自定义端点 / 本机 Ollama 默认不自动开启，用户手动选择时使用标准 reasoning_effort', () => {
    const url = 'http://127.0.0.1:11434/v1/chat/completions';
    const spec = resolveThinkingSpec(url, 'qwen2.5:7b');
    expect(spec.isKnownCatalog).toBe(false);
    expect(spec.supported).toBe(true);
    expect(spec.defaultLevel).toBeUndefined();
    expect(reconcileThinking(url, 'qwen2.5:7b', undefined, true)).toEqual({});
    expect(reconcileThinking(url, 'qwen2.5:7b', 'high', false)).toEqual({
      thinking: 'high',
      thinkingParams: { reasoning_effort: 'high' },
    });
  });

  it('maps the old high preference to On for a binary-only setting', () => {
    const url = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const spec = resolveThinkingSpec(url, 'qwen3.8-flash');
    expect(spec.binary).toBe(true);
    expect(reconcileThinking(url, 'qwen3.8-flash', 'high')).toEqual({
      thinking: 'medium', thinkingParams: { enable_thinking: true },
    });
  });

  it('does not turn on a hand-entered model unless the user selected a level', () => {
    const url = 'https://api.minimax.cn/v1/chat/completions';
    const model = 'MiniMax-M4-Highspeed';
    expect(resolveThinkingSpec(url, model).isCustomModel).toBe(true);
    expect(reconcileThinking(url, model, undefined, true)).toEqual({});
    expect(reconcileThinking(url, model, 'medium')).toMatchObject({ thinking: 'medium' });
  });
});
