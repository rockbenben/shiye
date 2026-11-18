/**
 * LAN=1 时把服务绑到 0.0.0.0（同一个 Wi-Fi 下的设备能连上，但要先有配对凭据，
 * 见 `access.ts`），不设就还是 127.0.0.1（只有这台机器自己能连）——这是这个项目第一次把 `data/` 暴露到
 * 本机之外，默认必须不变，开局域网必须是显式的一步。
 *
 * 只认字面量 `'1'`：`'true'`/`'yes'` 这类宽松写法不算，免得手滑设成别的
 * 值也意外打开了局域网。
 */
export function resolveBindHost(env: NodeJS.ProcessEnv): '0.0.0.0' | '127.0.0.1' {
  return env.LAN === '1' ? '0.0.0.0' : '127.0.0.1';
}

export const LAN_WARNING =
  '⚠️ 局域网模式已开启（LAN=1），服务绑在 0.0.0.0。设备需要配对凭据，修改服务设置及含密钥备份需要管理员权限。请在可信网络使用。';

/**
 * 只有真的绑了 0.0.0.0 才打印 `LAN_WARNING`。`log` 可注入是为了能在测试里断言
 * 「到底有没有打印、打印的是不是这句话」——`index.ts` 起真实端口监听，没法在
 * vitest 里断言「绑的是哪个 host」，这个函数把「要不要提示」这部分判断逻辑单独
 * 抽出来，`lanBind.test.ts` 测的就是这一半（起监听那一步仍然只能手工验证）。
 */
export function logLanWarningIfNeeded(hostname: string, log: (msg: string) => void = console.log): void {
  if (hostname === '0.0.0.0') log(LAN_WARNING);
}
