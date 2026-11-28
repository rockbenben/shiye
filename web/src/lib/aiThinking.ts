import type { AiThinkingLevel } from '../types.js';
import { PROVIDER_CATALOG, type CatalogModel, type CatalogProvider } from '../vendor/providerCatalog.generated.js';

type ThinkingWire = CatalogModel['thinkingWire'];

export interface ThinkingSpec {
  supported: boolean;
  isKnownCatalog: boolean;
  /** true 表示模型只有开/关两态（low/medium/high 线上载荷完全相同）。 */
  binary: boolean;
  canDisable: boolean;
  levels: readonly AiThinkingLevel[];
  defaultLevel: AiThinkingLevel | undefined;
  wireFor: (level: AiThinkingLevel | undefined) => Record<string, unknown> | undefined;
}

const ALL_LEVELS: readonly AiThinkingLevel[] = ['off', 'low', 'medium', 'high'];

function isThinkingLevel(v: string): v is AiThinkingLevel {
  return v === 'off' || v === 'low' || v === 'medium' || v === 'high';
}

function stripEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').toLowerCase();
}

function findOpenAiCatalogProvider(url: string): CatalogProvider | undefined {
  const target = stripEndpoint(url);
  if (!target) return undefined;
  for (const p of PROVIDER_CATALOG) {
    if (p.protocol !== 'openai') continue;
    for (const e of p.endpoints) {
      if (stripEndpoint(e.url) === target || stripEndpoint(e.baseUrl) === target) {
        return p;
      }
    }
  }
  return undefined;
}

function cloneWire(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function isBinaryWire(canDisable: boolean, levels: readonly AiThinkingLevel[], wire: ThinkingWire | undefined): boolean {
  if (!canDisable || !wire) return false;
  const nonOff = levels.filter((l) => l !== 'off');
  if (nonOff.length < 2) return false;
  const first = wire[nonOff[0]];
  if (!first) return false;
  const baseline = JSON.stringify(first);
  return nonOff.every((l) => wire[l] !== undefined && JSON.stringify(wire[l]) === baseline);
}

function pickDefaultLevel(levels: readonly AiThinkingLevel[], binary: boolean): AiThinkingLevel | undefined {
  if (levels.length === 0) return undefined;
  if (binary) return levels.includes('medium') ? 'medium' : levels.find((l) => l !== 'off') ?? levels[0];
  if (levels.includes('medium')) return 'medium';
  return levels.find((l) => l !== 'off') ?? levels[0];
}

function buildCatalogSpec(levels: readonly AiThinkingLevel[], canDisable: boolean, wire: ThinkingWire | undefined): ThinkingSpec {
  if (levels.length === 0) {
    return {
      supported: false,
      isKnownCatalog: true,
      binary: false,
      canDisable: false,
      levels: [],
      defaultLevel: undefined,
      wireFor: () => undefined,
    };
  }
  const binary = isBinaryWire(canDisable, levels, wire);
  return {
    supported: true,
    isKnownCatalog: true,
    binary,
    canDisable,
    levels,
    defaultLevel: pickDefaultLevel(levels, binary),
    wireFor: (level) => (level ? cloneWire(wire?.[level]) : undefined),
  };
}

function genericSpec(): ThinkingSpec {
  return {
    supported: true,
    isKnownCatalog: false,
    binary: false,
    canDisable: true,
    levels: ALL_LEVELS,
    defaultLevel: undefined,
    wireFor: (level) => (level ? { reasoning_effort: level === 'off' ? 'none' : level } : undefined),
  };
}

function wireFromProviderRules(provider: CatalogProvider, model: string): ThinkingWire | undefined {
  const trimmed = model.trim();
  if (trimmed && provider.thinkingWireIf) {
    for (const rule of provider.thinkingWireIf) {
      if (new RegExp(rule.pattern, 'i').test(trimmed)) return rule.wire;
    }
  }
  return provider.thinkingWire;
}

/** 根据当前接口地址和模型名，从厂商目录解析思考强度支持情况及请求体载荷。 */
export function resolveThinkingSpec(url: string, model: string): ThinkingSpec {
  const provider = findOpenAiCatalogProvider(url);
  if (!provider) return genericSpec();

  const trimmedModel = model.trim();
  const sku = trimmedModel ? provider.models.find((m) => m.id === trimmedModel) : undefined;
  if (sku) {
    if (!sku.thinking && !sku.thinkingWire) {
      return buildCatalogSpec([], false, undefined);
    }
    const wire = sku.thinkingWire;
    if (sku.thinkingLevels && sku.thinkingLevels.length > 0) {
      const levels = sku.thinkingLevels.filter(isThinkingLevel);
      return buildCatalogSpec(levels, false, wire);
    }
    if (sku.effortLevels && sku.effortLevels.length > 0) {
      const levels = ['off', ...sku.effortLevels.filter((x) => x !== 'off')].filter(isThinkingLevel);
      return buildCatalogSpec(levels, true, wire);
    }
    const levels = ALL_LEVELS.filter((k) => !wire || wire[k] !== undefined);
    return buildCatalogSpec(levels, levels.includes('off'), wire);
  }

  const fallbackWire = wireFromProviderRules(provider, trimmedModel);
  if (fallbackWire) {
    const levels = ALL_LEVELS.filter((k) => fallbackWire[k] !== undefined);
    return buildCatalogSpec(levels, levels.includes('off'), fallbackWire);
  }

  return genericSpec();
}

function clampLevel(spec: ThinkingSpec, target: AiThinkingLevel): AiThinkingLevel {
  if (spec.binary && target !== 'off') {
    return spec.levels.includes('medium') ? 'medium' : (spec.levels.find((l) => l !== 'off') ?? spec.levels[0]);
  }
  if (spec.levels.includes(target)) return target;
  if (target === 'off') return spec.levels[0];
  if (target === 'medium') return spec.levels.includes('low') ? 'low' : spec.levels[0];
  if (target === 'low') return spec.levels.find((l) => l !== 'off') ?? spec.levels[0];
  return spec.levels[spec.levels.length - 1];
}

/**
 * 在切换服务商、修改地址或切换模型后，重新对齐思考强度与请求体载荷。
 * `initDefault` 为 true 时（首次选中目录里的服务商），会自动为支持思考的模型打开默认强度。
 */
export function reconcileThinking(
  url: string,
  model: string,
  current: AiThinkingLevel | undefined,
  initDefault = false,
): { thinking?: AiThinkingLevel; thinkingParams?: Record<string, unknown> } {
  const spec = resolveThinkingSpec(url, model);
  if (!spec.supported || spec.levels.length === 0) return {};
  const target = current ?? (initDefault ? spec.defaultLevel : undefined);
  if (!target) return {};
  const level = clampLevel(spec, target);
  const params = spec.wireFor(level);
  return {
    thinking: level,
    ...(params ? { thinkingParams: params } : {}),
  };
}
