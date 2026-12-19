import { useRef, useState, type ComponentProps, type ComponentRef, type ReactNode } from 'react';
import {
  Alert, AutoComplete, Button, Flex, Form, Input, InputNumber, Radio, Select, Switch, Tag, Typography, type InputRef,
} from 'antd';
import { api } from '../api.js';
import type { AiCliKind, AiEndpoint, AiThinkingLevel, Settings } from '../types.js';
import {
  AI_PRESET_GROUP_LABEL, activeEndpoint, commonAiPresets, customEndpointId, endpointResourcesFor, findEndpointByBase, findSavedPresetEndpoint, modelSuggestionsFor,
  visibleAiPresets, type AiPreset, type AiPresetGroup,
} from '../lib/aiPresets.js';
import { reconcileThinking, reconcileThinkingSpec, resolveThinkingSpec } from '../lib/aiThinking.js';
import { setShowCodingPlans } from '../lib/showCodingPlans.js';
import { diagnoseApiError } from '../lib/aiApiDiagnostics.js';

export interface AiSettingsSectionProps {
  draft: Settings;
  setDraft: (next: Settings) => void;
  /**
   * 存着的那一份（GET 读回来的原样，密钥是打码形状）。只用来判一件事：
   * 这一条记录的地址是不是被挪到了**另一台机器**上——服务端对这种改动会把密钥清掉
   * （`server/src/settings.ts` 的 `mergeEndpoint`，理由写在它顶上），界面必须在他
   * 保存之前就说清楚，不能让他保存完对着一句 `Invalid API key` 猜是哪格错了。
   */
  stored: Settings;
  urlHistory: string[];
  showCodingPlans: boolean;
  setShowCodingPlansState: (show: boolean) => void;
}

/** CLI 每家工具的默认命令与说明 */
export const CLI_META: Record<AiCliKind, { defaultCmd: string; help: string }> = {
  claude: {
    defaultCmd: 'claude',
    help: '留空就用这台电脑上的 claude 命令。',
  },
  agy: {
    defaultCmd: 'agy',
    help: '留空就用这台电脑上的 agy 命令。',
  },
  codex: {
    defaultCmd: 'codex',
    help: '留空就用这台电脑上的 codex 命令。不写参数时它自己会补上非交互那一档。',
  },
  gemini: {
    defaultCmd: 'gemini',
    help: '留空就用这台电脑上的 gemini 命令。',
  },
  aider: {
    defaultCmd: 'aider',
    help: '留空就用这台电脑上的 aider 命令。',
  },
  custom: {
    defaultCmd: '命令名或完整路径，如 my-agent',
    help: '命令名或完整路径，留空退回 claude。',
  },
};

/** 开关辅助组件：自动补齐 aria-label，保证无障碍读屏可用 */
export function SwitchItem({ label, help, ...rest }: { label: string; help?: ReactNode } & ComponentProps<typeof Switch>) {
  return (
    <Form.Item label={label} help={help}>
      <Switch aria-label={label} {...rest} />
    </Form.Item>
  );
}

/** 数字输入辅助组件：关闭易误触的小箭头，统一打字输入 */
export function NumberItem({ label, help, ...rest }: { label: string; help?: ReactNode } & ComponentProps<typeof InputNumber>) {
  return (
    <Form.Item label={label} help={help}>
      <InputNumber controls={false} aria-label={label} {...rest} />
    </Form.Item>
  );
}

const LOCAL_MODEL_RECOMMENDATIONS = ['qwen2.5:7b', 'deepseek-r1:8b', 'llama3.1:8b', 'gemma2:9b'];
const PRESET_GROUPS: readonly AiPresetGroup[] = ['cloud', 'aggregator', 'local', 'coding'];
const THINKING_LABEL: Record<AiThinkingLevel, string> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function AiSettingsSection({
  draft,
  setDraft,
  stored,
  urlHistory,
  showCodingPlans,
  setShowCodingPlansState,
}: AiSettingsSectionProps) {
  const [aiTest, setAiTest] = useState<{ testing: boolean; error?: string | null; latencyMs?: number }>({ testing: false });

  const keyRef = useRef<InputRef>(null);
  const modelRef = useRef<ComponentRef<typeof AutoComplete>>(null);
  const urlRef = useRef<ComponentRef<typeof AutoComplete>>(null);

  /**
   * 当前选中那一条记录。没选（或者 id 悬空）就当一条空的来看——界面上全空，
   * 跟他刚装上第一次打开看到的样子一致。
   *
   * 下面所有「地址 / 模型 / 思考强度 / 密钥」的读写都走这一条，切服务商就是切记录，
   * 密钥与模型设置跟着记录走。
   */
  const rec: AiEndpoint = activeEndpoint(draft) ?? { baseUrl: '', key: '', model: '' };
  const url = rec.baseUrl;
  const savedEntries = Object.entries(draft.aiEndpoints).filter(([, item]) => item.baseUrl.trim() !== '');
  const countConfigured = savedEntries.length;

  const allPresets = visibleAiPresets(showCodingPlans, url);
  const savedUrls = savedEntries.map(([, item]) => item.baseUrl);
  const shownPresets = commonAiPresets(showCodingPlans, url, [...savedUrls, ...urlHistory], 6);

  const resources = endpointResourcesFor(url);
  const isCustomUrl = !!url.trim() && !resources;
  const noListModelVendor = resources?.hasModels === false;

  const suggestions = modelSuggestionsFor(url);
  const isLocalOrNoList = noListModelVendor || /^(https?:\/\/)?(127\.0\.0\.1|localhost)([:/]|$)/i.test(url);
  const modelOptions = suggestions.length
    ? [...suggestions]
    : isLocalOrNoList ? LOCAL_MODEL_RECOMMENDATIONS.map((name) => ({ value: name, label: name })) : [];
  const exactModelId = modelOptions.some((model) => model.value.toLowerCase() === rec.model.trim().toLowerCase());
  const thinkingSpec = resolveThinkingSpec(url, rec.model);

  /** 替换当前记录，并清除过期的测试连接结论。 */
  const replaceRec = (nextRec: AiEndpoint) => {
    if (!draft.aiEndpointId) return;
    setDraft({
      ...draft,
      aiEndpoints: { ...draft.aiEndpoints, [draft.aiEndpointId]: nextRec },
    });
    setAiTest({ testing: false });
  };

  /** 改当前这条记录的一个字段。 */
  const patchRec = (patch: Partial<AiEndpoint>) => {
    replaceRec({ ...rec, ...patch });
  };

  const withReconciledThinking = (
    base: AiEndpoint,
    nextUrl: string,
    nextModel: string,
    initDefault: boolean,
  ): AiEndpoint => {
    const next: AiEndpoint = { ...base };
    delete next.thinking;
    delete next.thinkingParams;
    const synced = reconcileThinking(nextUrl, nextModel, base.thinking, initDefault, nextModel === base.model && nextUrl === base.baseUrl ? base.thinkingParams : undefined);
    if (synced.thinking) next.thinking = synced.thinking;
    if (synced.thinkingParams) next.thinkingParams = synced.thinkingParams;
    return next;
  };

  /** 这一枚芯片代表的那条记录（按地址找，理由见 `findEndpointByBase`）。 */
  const recordFor = (p: AiPreset) => findSavedPresetEndpoint(draft.aiEndpoints, p);

  /** 芯片亮不亮 = 当前选中的那条记录是不是它。 */
  const picked = (p: AiPreset) => {
    const hit = recordFor(p);
    return !!hit && hit.id === draft.aiEndpointId;
  };

  const pickPreset = (p: AiPreset) => {
    (document.activeElement as HTMLElement | null)?.blur();
    const hit = recordFor(p);
    const id = hit?.id ?? (Object.hasOwn(draft.aiEndpoints, p.providerKey) ? customEndpointId(p.url) : p.providerKey);
    const next: AiEndpoint = hit?.rec ?? withReconciledThinking(
      { baseUrl: p.url, key: '', model: p.model },
      p.url,
      p.model,
      true,
    );
    setDraft({ ...draft, aiEndpointId: id, aiEndpoints: { ...draft.aiEndpoints, [id]: next } });
    setAiTest({ testing: false });
    if (!next.key && !p.keyOptional) keyRef.current?.focus();
    else if (!next.model) modelRef.current?.focus();
  };

  const pickSavedEndpoint = (id: string) => {
    const target = draft.aiEndpoints[id];
    if (!target) return;
    setDraft({ ...draft, aiEndpointId: id });
    setAiTest({ testing: false });
  };

  /** 「自定义」那颗建出来的空白记录用的哨兵 id。 */
  const CUSTOM_DRAFT_ID = 'custom:';

  /** 「自定义」= 起一条空白记录，光标进地址框。 */
  const pickCustom = () => {
    (document.activeElement as HTMLElement | null)?.blur();
    setDraft({
      ...draft,
      aiEndpointId: CUSTOM_DRAFT_ID,
      aiEndpoints: { ...draft.aiEndpoints, [CUSTOM_DRAFT_ID]: { baseUrl: '', key: '', model: '' } },
    });
    setAiTest({ testing: false });
    urlRef.current?.focus();
  };

  /** 地址框改动时更新当前记录（必要时迁 id 或切回已有记录），并重新对齐思考参数。 */
  const setBaseUrl = (v: string) => {
    const hit = findEndpointByBase(draft.aiEndpoints, { url: v, base: v });
    if (hit && hit.id !== draft.aiEndpointId) {
      setDraft({ ...draft, aiEndpointId: hit.id });
      setAiTest({ testing: false });
      return;
    }
    if (draft.aiEndpointId?.startsWith('custom:')) {
      const id = customEndpointId(v);
      const rest = { ...draft.aiEndpoints };
      delete rest[draft.aiEndpointId];
      const nextRec = withReconciledThinking({ ...rec, baseUrl: v }, v, rec.model, false);
      setDraft({
        ...draft,
        aiEndpointId: id,
        aiEndpoints: { ...rest, [id]: nextRec },
      });
      setAiTest({ testing: false });
      return;
    }
    if (draft.aiEndpointId) {
      replaceRec(withReconciledThinking({ ...rec, baseUrl: v }, v, rec.model, false));
      return;
    }
    if (!v.trim()) { setDraft({ ...draft, aiEndpointId: '' }); return; }
    const id = customEndpointId(v);
    setDraft({
      ...draft,
      aiEndpointId: id,
      aiEndpoints: { ...draft.aiEndpoints, [id]: withReconciledThinking({ baseUrl: v, key: '', model: '' }, v, '', false) },
    });
    setAiTest({ testing: false });
  };

  const setModel = (v: string) => {
    const nextSpec = resolveThinkingSpec(url, v);
    if (thinkingSpec.isCustomModel !== nextSpec.isCustomModel) {
      replaceRec(withReconciledThinking({ ...rec, model: v, thinking: undefined, thinkingParams: undefined }, url, v, !nextSpec.isCustomModel));
      return;
    }
    replaceRec(withReconciledThinking({ ...rec, model: v }, url, v, false));
  };

  const setThinkingLevel = (level: '' | AiThinkingLevel) => {
    if (!draft.aiEndpointId) return;
    if (!level) {
      const next: AiEndpoint = { ...rec };
      delete next.thinking;
      delete next.thinkingParams;
      replaceRec(next);
      return;
    }
    const params = thinkingSpec.wireFor(level);
    const next: AiEndpoint = { ...rec, thinking: level };
    if (params) next.thinkingParams = params;
    else delete next.thinkingParams;
    replaceRec(next);
  };

  const movedHost = (() => {
    const prev = stored.aiEndpoints[draft.aiEndpointId]?.baseUrl;
    if (!prev || !url) return false;
    const origin = (u: string) => { try { return new URL(u).origin.toLowerCase(); } catch { return ''; } };
    const a = origin(prev); const b = origin(url);
    return a !== '' && b !== '' && a !== b;
  })();

  /** 删掉当前这一条记录（连带它的密钥）。 */
  const forgetThis = () => {
    const id = draft.aiEndpointId;
    const rest: Record<string, AiEndpoint> = {};
    for (const [k, v] of Object.entries(draft.aiEndpoints)) if (k !== id) rest[k] = v;
    setDraft({ ...draft, aiEndpointId: '', aiEndpoints: rest });
    setAiTest({ testing: false });
  };

  const handleTestConnection = async () => {
    setAiTest({ testing: true });
    const start = performance.now();
    try {
      const r = await api.testAi({
        endpointId: draft.aiEndpointId || undefined,
        baseUrl: rec.baseUrl,
        model: rec.model,
        apiKey: rec.key,
        ...(rec.thinking ? { thinking: rec.thinking } : {}),
        ...(rec.thinkingParams ? { thinkingParams: rec.thinkingParams } : {}),
      });
      const latency = Math.round(performance.now() - start);
      setAiTest({ testing: false, error: r.ok ? null : r.error, latencyMs: latency });
    } catch (e) {
      setAiTest({ testing: false, error: (e as Error).message });
    }
  };

  const diag = aiTest.error ? diagnoseApiError(aiTest.error) : null;

  // 组装分组可搜索下拉选项：已配置 + 按用途分组的厂商目录
  const selectorGroups: Array<{
    label: string;
    options: Array<{ value: string; label: string; searchText: string }>;
  }> = [];

  if (savedEntries.length > 0) {
    selectorGroups.push({
      label: `已配置（${savedEntries.length}）`,
      options: savedEntries.map(([id, item]) => {
        const matched = allPresets.find((p) => findSavedPresetEndpoint({ [id]: item }, p));
        const title = matched?.label ?? hostOf(item.baseUrl);
        return {
          value: `saved:${id}`,
          label: item.model ? `${title} · ${item.model}` : title,
          searchText: `${title} ${item.baseUrl} ${item.model} ${id}`,
        };
      }),
    });
  }

  for (const g of PRESET_GROUPS) {
    const items = allPresets.filter((p) => p.group === g);
    if (items.length === 0) continue;
    selectorGroups.push({
      label: AI_PRESET_GROUP_LABEL[g],
      options: items.map((p) => ({
        value: `preset:${p.providerKey}`,
        label: p.label,
        searchText: `${p.label} ${p.providerKey} ${p.url}`,
      })),
    });
  }

  const activePreset = allPresets.find((p) => picked(p));
  const selectorValue = draft.aiEndpointId && draft.aiEndpoints[draft.aiEndpointId]?.baseUrl.trim()
    ? `saved:${draft.aiEndpointId}`
    : (activePreset ? `preset:${activePreset.providerKey}` : undefined);

  const thinkingUiValue = reconcileThinkingSpec(thinkingSpec, rec.thinking, false, rec.thinkingParams).thinking ?? '';
  const lowestLevel = thinkingSpec.levels.find(level => level !== 'off');

  const thinkingOptions: Array<{ value: '' | AiThinkingLevel; label: string }> = [
    { value: '', label: '默认' },
    ...(thinkingSpec.binary
      ? [
          { value: 'off' as const, label: '关闭' },
          {
            value: (thinkingSpec.levels.includes('medium')
              ? 'medium'
              : (thinkingSpec.levels.find((l) => l !== 'off') ?? 'medium')) as AiThinkingLevel,
            label: '开启',
          },
        ]
      : thinkingSpec.levels.map((lvl) => ({ value: lvl, label: lvl === 'off' && thinkingSpec.hasMinimal ? '最低' : THINKING_LABEL[lvl] }))),
  ];

  const thinkingHelp = (() => {
    if (!draft.aiEndpointId) return '先在上面选一家服务商（或填写接口地址），再设定这一家的思考强度。';
    if (!thinkingSpec.supported) return '此接口与型号没有已核实的思考档位，调用时不附带思考参数。';
    if (!thinkingUiValue) return '当前为「默认」：不额外传思考参数，由接口服务端自己决定。';
    if (thinkingUiValue === 'off') {
      return thinkingSpec.hasMinimal
        ? '已设为最低思考强度；该模型仍会进行推理。'
        : '已关闭思考：跳过推理过程，响应更快、消耗更少。';
    }
    return thinkingSpec.canDisable
      ? '已开启思考，提升复杂随手记拆解与回顾的准确度。'
      : thinkingSpec.hasMinimal
        ? '已开启思考（该模型不支持关闭思考，可选「最低」）。'
        : `已开启思考（该模型不支持关闭思考${lowestLevel ? `，最低档为「${THINKING_LABEL[lowestLevel]}」` : ''}）。`;
  })();

  return (
    <>
      <h3 className="ink-set-group">谁来拆</h3>
      <Form.Item label="怎么叫 AI" help="本机命令行需要先安装对应工具。调接口支持 OpenAI 兼容的 Chat Completions 服务。">
        <Radio.Group
          value={draft.aiMode}
          optionType="button"
          buttonStyle="solid"
          onChange={(e) => setDraft({ ...draft, aiMode: e.target.value as Settings['aiMode'] })}
          options={[
            { value: 'cli', label: '本机命令行' },
            { value: 'api', label: '调接口' },
          ]}
        />
      </Form.Item>

      {draft.aiMode === 'cli' && (
        <div className="ink-ai-card">
          <Form.Item label="命令行工具" help="下面这几家挑一个：Claude Code、Antigravity（agy）、Codex、Gemini CLI、Aider；自己的命令选「自定义」。">
            <Radio.Group
              value={draft.aiCli ?? 'claude'}
              optionType="button"
              buttonStyle="solid"
              onChange={(e) => setDraft({ ...draft, aiCli: e.target.value as Settings['aiCli'] })}
              options={[
                { value: 'claude', label: 'Claude Code' },
                { value: 'agy', label: 'Antigravity CLI (agy)' },
                { value: 'codex', label: 'OpenAI Codex' },
                { value: 'gemini', label: 'Gemini CLI' },
                { value: 'aider', label: 'Aider' },
                { value: 'custom', label: '自定义' },
              ]}
            />
          </Form.Item>

          <Form.Item
            label={draft.aiCli === 'custom' ? '命令或路径' : '命令路径（可选）'}
            help={CLI_META[draft.aiCli ?? 'claude']?.help ?? CLI_META.claude.help}
          >
            <Input
              value={draft.aiCliPath ?? ''}
              placeholder={CLI_META[draft.aiCli ?? 'claude']?.defaultCmd ?? 'claude'}
              aria-label="命令行工具路径"
              onChange={(e) => setDraft({ ...draft, aiCliPath: e.target.value })}
            />
          </Form.Item>

          {draft.aiCli === 'custom' && (
            <Form.Item
              label="参数模板"
              help='用空格分开。要放提示词的地方写 {prompt}；不写就自动加在最后面。'
            >
              <Input
                value={draft.aiCliCustomArgs ?? ''}
                placeholder='-p "{prompt}" --mode accept-edits --dangerously-skip-permissions'
                aria-label="自定义命令行参数"
                onChange={(e) => setDraft({ ...draft, aiCliCustomArgs: e.target.value })}
              />
            </Form.Item>
          )}
        </div>
      )}

      {draft.aiMode === 'api' && (
        <div className="ink-ai-card">
          <Form.Item
            label={
              <div className="ink-ai-vendor-head">
                <span>服务商</span>
                {(countConfigured > 0 || resources?.docs) && (
                  <Flex wrap align="baseline" gap={8}>
                    {countConfigured > 0 && <span className="ink-ai-saved-count">已配置 {countConfigured} 家</span>}
                    {resources?.docs && <Typography.Link className="ink-ai-resource" href={resources.docs} target="_blank" rel="noreferrer">API 文档</Typography.Link>}
                  </Flex>
                )}
              </div>
            }
          >
            <div className="ink-ai-vendor-bar">
              <Select
                showSearch
                aria-label="选择厂商"
                className="ink-ai-vendor-select"
                placeholder="选择或搜索服务商"
                notFoundContent="没有匹配的服务商"
                value={selectorValue}
                options={selectorGroups}
                filterOption={(input, option) => {
                  const q = input.trim().toLowerCase();
                  if (!q) return true;
                  const meta = option as { searchText?: string; label?: unknown } | undefined;
                  const hay = (meta?.searchText ?? String(meta?.label ?? '')).toLowerCase();
                  return hay.includes(q);
                }}
                onChange={(val: string) => {
                  if (val.startsWith('saved:')) {
                    pickSavedEndpoint(val.slice('saved:'.length));
                    return;
                  }
                  if (val.startsWith('preset:')) {
                    const key = val.slice('preset:'.length);
                    const found = allPresets.find((p) => p.providerKey === key);
                    if (found) pickPreset(found);
                  }
                }}
              />
              <Button size="middle" type="dashed" onClick={pickCustom}>
                自定义
              </Button>
            </div>

            <div className="ink-ai-chips">
              {shownPresets.map((p) => {
                const configured = !!recordFor(p)?.rec.baseUrl.trim();
                return (
                  <Tag.CheckableTag
                    key={p.providerKey}
                    className={configured ? 'ink-ai-chip-saved' : undefined}
                    checked={picked(p)}
                    onChange={() => pickPreset(p)}
                  >
                    {p.label}
                  </Tag.CheckableTag>
                );
              })}
            </div>

          </Form.Item>

          <Form.Item
            label="接口地址"
            help={(
              <>
                {isCustomUrl && '此地址不在厂商目录里。'}
                支持 Base URL 或完整的 Chat Completions 地址。
              </>
            )}
          >
            <AutoComplete
              ref={urlRef}
              aria-label="接口地址"
              value={url}
              placeholder="https://…/v1/chat/completions"
              filterOption={false}
              options={urlHistory.map((u) => ({ value: u }))}
              onChange={setBaseUrl}
            >
              <Input spellCheck={false} />
            </AutoComplete>
          </Form.Item>

          <Form.Item
            label="模型"
            help={
              !draft.aiEndpointId
                ? '选择服务商或填写接口地址后可用。'
                : isLocalOrNoList
                  ? (rec.model && noListModelVendor ? '当前模型 ID 是之前填的，请核对服务上实际安装的模型。' : '填写服务上实际安装的模型 ID。')
                  : (suggestions.length ? '可按名称或 ID 搜索，也可以直接输入模型 ID。' : '填写服务商提供的模型 ID。')
            }
          >
            <AutoComplete
              ref={modelRef}
              aria-label="模型"
              disabled={!draft.aiEndpointId}
              value={rec.model}
              placeholder={modelOptions.length ? '选择或输入模型 ID' : '输入模型 ID'}
              options={modelOptions}
              filterOption={(input, option) => {
                const query = input.trim().toLowerCase();
                return exactModelId || !!option && (option.value.toLowerCase().includes(query) || option.label.toLowerCase().includes(query));
              }}
              optionRender={({ data }) => (
                <div className="ink-ai-model-option">
                  <div>{data.label}</div>
                  {data.label !== data.value && <Typography.Text type="secondary">{data.value}</Typography.Text>}
                </div>
              )}
              onChange={(v: string) => setModel(v)}
            >
              <Input spellCheck={false} />
            </AutoComplete>
          </Form.Item>

          <Form.Item label="思考强度" help={thinkingHelp}>
            {thinkingSpec.supported ? (
              <Radio.Group
                aria-label="思考强度"
                size="small"
                optionType="button"
                buttonStyle="solid"
                disabled={!draft.aiEndpointId}
                value={thinkingUiValue}
                onChange={(e) => setThinkingLevel(e.target.value as '' | AiThinkingLevel)}
                options={thinkingOptions}
              />
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                当前模型不支持调节思考强度
              </Typography.Text>
            )}
          </Form.Item>

          <Form.Item
            label={(
              <Flex wrap align="baseline" gap={8}>
                <span>密钥</span>
                {resources?.apiKeyUrl && <Typography.Link className="ink-ai-resource" href={resources.apiKeyUrl} target="_blank" rel="noreferrer">获取密钥</Typography.Link>}
              </Flex>
            )}
            help={
              !draft.aiEndpointId
                ? '选择服务商或填写接口地址后可用。'
                : url && !movedHost && !rec.key && !isLocalOrNoList
                  ? '这家还没配密钥。'
                  : '密钥随服务商配置保存。'
            }
          >
            <Input.Password
              ref={keyRef}
              aria-label="密钥"
              disabled={!draft.aiEndpointId}
              value={rec.key}
              autoComplete="off"
              placeholder="留空 = 不带密钥"
              onChange={(e) => patchRec({ key: e.target.value })}
            />
            {movedHost && (
              <Typography.Paragraph type="warning" style={{ fontSize: 12, marginTop: 4, marginBottom: 0 }}>
                接口地址的来源已变更，密钥要重填一次。保存时会清除原密钥。
              </Typography.Paragraph>
            )}
          </Form.Item>

          <div className="ink-ai-connection">
            <Button
              loading={aiTest.testing}
              onClick={handleTestConnection}
            >
              测试连接
            </Button>
            {aiTest.error !== undefined && !aiTest.testing && (
              <Alert
                style={{ marginTop: 8 }}
                type={aiTest.error === null ? 'success' : 'error'}
                showIcon
                message={
                  aiTest.error === null
                    ? (aiTest.latencyMs !== undefined ? `连接成功 · ${aiTest.latencyMs} ms` : '连接成功')
                    : aiTest.error
                }
                description={
                  aiTest.error && diag ? (
                    <div style={{ marginTop: 4 }}>
                      <strong style={{ color: 'inherit' }}>{diag.category}</strong>：{diag.suggestion}
                    </div>
                  ) : undefined
                }
              />
            )}
          </div>
          <details className="ink-ai-advanced">
            <summary>{showCodingPlans ? '高级选项 · 已显示套餐节点' : '高级选项'}</summary>
            <div className="ink-ai-advanced-body">
              <label className="ink-ai-plan-toggle">
                <Switch
                  size="small"
                  checked={showCodingPlans}
                  aria-label="显示订阅套餐节点（Coding Plan / Token Plan）"
                  onChange={(next) => {
                    setShowCodingPlansState(next);
                    setShowCodingPlans(next);
                  }}
                />
                显示订阅套餐节点
              </label>
              <Typography.Text type="secondary">
                套餐仅限在允许的 AI 编程工具中交互式使用。超出范围可能导致订阅停用或账号、密钥被封禁。
              </Typography.Text>
              {draft.aiEndpointId && (
                <div><Button danger type="text" onClick={forgetThis}>忘掉当前配置</Button></div>
              )}
            </div>
          </details>
        </div>
      )}

      <h3 className="ink-set-group">什么时候拆</h3>
      <div className="ink-ai-card">
        <SwitchItem
          label="每周想法回顾"
          help="有新增或编辑过的记录时，AI 每周回顾一次。结果在「回顾 → 想法回顾」。"
          checked={draft.weeklyIdeaReview ?? false}
          onChange={(weeklyIdeaReview) => setDraft({ ...draft, weeklyIdeaReview })}
        />
        <SwitchItem
          label="自动拆解"
          help="记录里出现还没处理的条目，等一段时间没有新动静就自动拆一次；拆不动的条目不会无限重试，「重新拆解」或点「立即整理」能让它重新排上。"
          checked={draft.autoExpand}
          onChange={(v) => setDraft({ ...draft, autoExpand: v })}
        />
        <NumberItem
          label="自动拆解延迟"
          help="连着记好几条只算一批，每来一条重新计时。10～3600 秒，默认 60。"
          min={10}
          max={3600}
          value={draft.autoExpandDelaySec}
          disabled={!draft.autoExpand}
          addonAfter="秒"
          onChange={(v) => setDraft({ ...draft, autoExpandDelaySec: typeof v === 'number' ? v : draft.autoExpandDelaySec })}
        />
      </div>
    </>
  );
}
