import type { AiThinkingLevel } from '../types.js';
import { catalogThinkingPayloadEquals, findCatalogProviderByEndpoint, findCatalogThinkingPolicy, type CatalogModel } from '../vendor/providerCatalog.generated.js';

type ThinkingWire = CatalogModel['thinkingWire'];

export interface ThinkingSpec {
  supported: boolean;
  isKnownCatalog: boolean;
  isCustomModel: boolean;
  /** true 表示模型只有开/关两态（low/medium/high 线上载荷完全相同）。 */
  binary: boolean;
  canDisable: boolean;
  hasMinimal: boolean;
  levels: readonly AiThinkingLevel[];
  defaultLevel: AiThinkingLevel | undefined;
  wireFor: (level: AiThinkingLevel | undefined) => Record<string, unknown> | undefined;
}

const ALL_LEVELS: readonly AiThinkingLevel[] = ['off', 'low', 'medium', 'high'];

function wireHasMinimal(wire: ThinkingWire | undefined): boolean {
  const off = wire?.off;
  const reasoning = off?.reasoning as Record<string, unknown> | undefined;
  return off?.reasoning_effort === 'minimal' || reasoning?.effort === 'minimal';
}

function wireHasRealOff(wire: ThinkingWire | undefined): boolean {
  if (!wire?.off || wireHasMinimal(wire)) return false;
  if (wire.low && catalogThinkingPayloadEquals(wire.off, wire.low)) return false;
  return true;
}

function cloneWire(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function isBinaryWire(canDisable: boolean, levels: readonly AiThinkingLevel[], wire: ThinkingWire | undefined): boolean {
  if (!canDisable || !wire) return false;
  const nonOff = levels.filter((l) => l !== 'off');
  if (nonOff.length === 1) return !!wire.on;
  if (nonOff.length < 2) return false;
  const first = wire[nonOff[0]];
  if (!first) return false;
  return nonOff.every(l => catalogThinkingPayloadEquals(wire[l], first));
}

function pickDefaultLevel(levels: readonly AiThinkingLevel[]): AiThinkingLevel | undefined {
  return levels.includes('medium') ? 'medium' : levels.find(l => l !== 'off') ?? levels[0];
}

function buildCatalogSpec(
  levels: readonly AiThinkingLevel[],
  canDisable: boolean,
  wire: ThinkingWire | undefined,
  isCustomModel = false,
): ThinkingSpec {
  return {
    supported: levels.length > 0,
    isKnownCatalog: true,
    isCustomModel,
    binary: isBinaryWire(canDisable, levels, wire),
    canDisable,
    hasMinimal: levels.includes('off') && wireHasMinimal(wire),
    levels,
    defaultLevel: isCustomModel ? undefined : pickDefaultLevel(levels),
    wireFor: (level) => (level ? cloneWire(wire?.[level]) : undefined),
  };
}

function genericSpec(): ThinkingSpec {
  return {
    supported: true,
    isKnownCatalog: false,
    isCustomModel: true,
    binary: false,
    canDisable: true,
    hasMinimal: false,
    levels: ALL_LEVELS,
    defaultLevel: undefined,
    wireFor: (level) => (level ? { reasoning_effort: level === 'off' ? 'none' : level } : undefined),
  };
}

/** 根据实际端点及精确型号使用已核实的档位，不把目录默认参数套给未知型号。 */
export function resolveThinkingSpec(url: string, model: string): ThinkingSpec {
  // Match the server's documented completion of a host-only Chat Completions URL.
  const actual = /^https:\/\/[^/]+\/?$/i.test(url.trim()) ? url.trim().replace(/\/$/, '') + '/v1' : url;
  const provider = findCatalogProviderByEndpoint(actual, 'openai');
  if (!provider) return genericSpec();

  const id = model.trim();
  const isCustomModel = !provider.models.some(m => m.id === id);
  const raw = findCatalogThinkingPolicy(provider, id, actual)?.thinkingWire;
  if (!raw) return buildCatalogSpec([], false, undefined, isCustomModel);
  // The app historically stores four choices. Represent an explicit upstream On
  // as the existing medium preference rather than inventing additional tiers.
  const wire = raw.on && !raw.low && !raw.medium && !raw.high ? { ...raw, medium: raw.on } : raw;
  const canDisable = wireHasRealOff(wire);
  const levels = ALL_LEVELS.filter(level => wire[level] && (level !== 'off' || canDisable || wireHasMinimal(wire)));
  return buildCatalogSpec(levels, canDisable, wire, isCustomModel);
}

function clampLevel(spec: ThinkingSpec, target: AiThinkingLevel, savedParams?: Record<string, unknown>): AiThinkingLevel {
  if (spec.binary && target !== 'off') {
    return spec.levels.includes('medium') ? 'medium' : (spec.levels.find((l) => l !== 'off') ?? spec.levels[0]);
  }
  if (spec.levels.includes(target)) return target;
  if (target !== 'off' && savedParams) {
    const exact = spec.levels.find(l => l !== 'off' &&
      catalogThinkingPayloadEquals(spec.wireFor(l), savedParams));
    if (exact) return exact;
  }
  return spec.levels.find(l => l !== 'off') ?? spec.levels[0];
}

/**
 * 在切换服务商、修改地址或切换模型后，重新对齐思考强度与请求体载荷。
 * `initDefault` 为 true 时（首次选中目录里的服务商，或从手填模型切回目录里的已知模型），
 * 会自动为支持思考的模型打开默认强度；手填模型没有目录默认档，不会自动带参数。
 */
export function reconcileThinking(
  url: string,
  model: string,
  current: AiThinkingLevel | undefined,
  initDefault = false,
  savedParams?: Record<string, unknown>,
): { thinking?: AiThinkingLevel; thinkingParams?: Record<string, unknown> } {
  return reconcileThinkingSpec(resolveThinkingSpec(url, model), current, initDefault, savedParams);
}

/** Reuse an already resolved spec when displaying a saved setting. */
export function reconcileThinkingSpec(
  spec: ThinkingSpec,
  current: AiThinkingLevel | undefined,
  initDefault = false,
  savedParams?: Record<string, unknown>,
): { thinking?: AiThinkingLevel; thinkingParams?: Record<string, unknown> } {
  if (!spec.supported) return {};
  const target = current ?? (initDefault ? spec.defaultLevel : undefined);
  if (!target || (target === 'off' && spec.isKnownCatalog && spec.isCustomModel && !spec.levels.includes('off'))) return {};
  const level = clampLevel(spec, target, savedParams);
  const params = spec.wireFor(level);
  return {
    thinking: level,
    ...(params ? { thinkingParams: params } : {}),
  };
}
