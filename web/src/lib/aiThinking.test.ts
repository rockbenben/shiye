import { describe, expect, it } from 'vitest';
import { reconcileThinking, resolveThinkingSpec } from './aiThinking.js';

describe('aiThinking：按厂商目录解析思考强度与载荷', () => {
  it('OpenAI GPT-6.2 Sol 仅支持 low/medium/high，不可关闭，默认 medium', () => {
    const spec = resolveThinkingSpec('https://api.openai.com/v1/chat/completions', 'gpt-6.2-sol');
    expect(spec.supported).toBe(true);
    expect(spec.isKnownCatalog).toBe(true);
    expect(spec.binary).toBe(false);
    expect(spec.canDisable).toBe(false);
    expect(spec.levels).toEqual(['low', 'medium', 'high']);
    expect(spec.defaultLevel).toBe('medium');
    expect(spec.wireFor('medium')).toEqual({ reasoning_effort: 'medium' });
    expect(spec.wireFor('high')).toEqual({ reasoning_effort: 'high' });

    expect(reconcileThinking('https://api.openai.com/v1', 'gpt-6.2-sol', undefined, true)).toEqual({
      thinking: 'medium',
      thinkingParams: { reasoning_effort: 'medium' },
    });
  });

  it('Google AI Studio (OpenAI 兼容面) 默认打开 medium 并输出 reasoning_effort', () => {
    const url = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
    const spec = resolveThinkingSpec(url, 'gemini-4-hydrogen');
    expect(spec.supported).toBe(true);
    expect(spec.canDisable).toBe(false);
    expect(spec.levels).toEqual(['low', 'medium', 'high']);
    expect(reconcileThinking(url, 'gemini-4-hydrogen', undefined, true)).toEqual({
      thinking: 'medium',
      thinkingParams: { reasoning_effort: 'medium' },
    });
  });

  it('Kimi K3 / GLM-5.3 只支持 low/high 两档，会把 medium 钳位到 low', () => {
    const url = 'https://api.moonshot.cn/v1/chat/completions';
    const spec = resolveThinkingSpec(url, 'kimi-k3');
    expect(spec.levels).toEqual(['low', 'high']);
    expect(spec.canDisable).toBe(false);
    expect(reconcileThinking(url, 'kimi-k3', 'medium', false)).toEqual({
      thinking: 'low',
      thinkingParams: { reasoning_effort: 'low' },
    });
  });

  it('DeepSeek 属于开/关两态，开启时带出厂商载荷', () => {
    const url = 'https://api.deepseek.com/chat/completions';
    const spec = resolveThinkingSpec(url, 'deepseek-flash');
    expect(spec.supported).toBe(true);
    expect(spec.canDisable).toBe(true);
    expect(spec.binary).toBe(true);
    expect(spec.wireFor('off')).toEqual({ thinking: { type: 'disabled' } });
    expect(spec.wireFor('medium')).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });

    expect(reconcileThinking(url, 'deepseek-flash', undefined, true)).toEqual({
      thinking: 'medium',
      thinkingParams: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
    });
  });

  it('OpenRouter 的 effortLevels（含 off 且缺 medium）正确收窄档位', () => {
    const url = 'https://openrouter.ai/api/v1/chat/completions';
    const spec = resolveThinkingSpec(url, 'deepseek/deepseek-v4.1-flash');
    expect(spec.canDisable).toBe(true);
    expect(spec.levels).toEqual(['off', 'low', 'high']);
  });

  it('明确标注不支持思考的 SKU 返回 supported: false 并清除思考参数', () => {
    const url = 'https://api.siliconflow.cn/v1/chat/completions';
    const spec = resolveThinkingSpec(url, 'Qwen/Qwen3.8-27B');
    expect(spec.supported).toBe(false);
    expect(reconcileThinking(url, 'Qwen/Qwen3.8-27B', 'high', true)).toEqual({});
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
});
