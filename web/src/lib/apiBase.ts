import { Preferences } from '@capacitor/preferences';

/**
 * `/api/...` 请求前面加的可选 base 前缀。
 *
 * 桌面版 WebView 加载的就是本机服务，相对路径够用——`getApiBase()` 恒为空
 * 字符串，`api.ts` 拼出来的路径跟没有这层时逐字节相同。手机上 `localhost`
 * 是手机自己，要连桌面服务得指到局域网地址（`http://192.168.x.x:30035`），
 * 由用户在「地址设置」里填、`setApiBase()` 存下来（见 `components/ServerSetup.tsx`）。
 *
 * **存储换成了 `@capacitor/preferences`**（Task 1 先用 `localStorage` 占位，
 * 见那份实现留下的注释）。换存储后端只该改这一个文件——`api.ts`、
 * `ServerSetup.tsx`、别的调用方不用碰，也不用知道底层存的是什么。
 * **存的值后来又包了一层**：配过配对凭据之后落盘的是
 * `{url, token, instanceId}` 的 JSON，没配过时仍是裸的地址串（读的时候两种
 * 都认，见 `ensureLoaded()`）；`setApiBase()` 因此不再返回 `void` 而是返回
 * 落盘那一步的 `Promise`。「同步读」仍然只靠内存镜像——`getApiBase()`/
 * `getDeviceToken()`/`getInstanceId()` 都是同步的。
 *
 * **这里面唯一的难点**：`Preferences` 的每个方法都是 `Promise`（哪怕它的
 * web 回退就是同步的 `localStorage`，接口形状也是 async 的），但
 * `getApiBase()` 的调用方（`api.ts` 的 `req()`/`subscribe()`/`attachmentUrl()`，
 * 每次请求都要用它）全是同步调用，不能都改成 `await`——那会把改动面从
 * `apiBase.ts` 一个文件炸到 `api.ts` 全文件，正是这一层存在的意义要防的事。
 *
 * 解法：模块内存里存一份镜像 `cache`，模块一加载就异步拉一次持久化的值填进去
 * （`ensureLoaded()`，只发起一次，幂等）。`getApiBase()` 永远同步读这份镜像。
 * **现在入口那一步就把这个窗口关掉了**：`main.tsx` 在 `createRoot()` 之前
 * `await apiBaseReady()`，React 挂载时镜像一定已经落定。下面这段是没等它时
 * 的代价，留着说明 `apiBaseReady()` 为什么存在、以及别的入口（测试、以后再加
 * 的启动路径）漏掉那一步会看到什么：代价是一个真实但极短的启动竞态——原生
 * `Preferences` 的一次读取是一趟 WebView↔原生桥的往返，通常在个位数毫秒内
 * 完成，比 React 首次渲染+挂载副作用还快；`api.ts` 的每次请求接受这个理论上
 * 存在、实测够不到的窗口。赌输了的后果比「5 秒后自己翻回来」要重——5 秒只是
 * `isOnline()` 那份缓存的 TTL，不是自动重探的触发点，真正会重新探测的只有
 * `refreshOffline()`（挂载时、SSE 的 `onOpen`、和 App.tsx 里 60 秒一次的
 * tick 会调它）。而赌输这一拍，`subscribe()` 已经把这个空 base 焊进了
 * `EventSource` 的构造 URL 里，此后 `onOpen` 不会再来——这个会话的 SSE 全程
 * 是死的，离线横幅要等到 60 秒那次 tick 才会翻回「在线」。**以前这个窗口的
 * 后果严重得多**（App.tsx 拿它判「要不要弹整页的 ServerSetup」，赌输就是已经
 * 配过地址的人被拦在一面墙前面），那面墙已经删了，那个调用方也没了；SSE 会
 * 因此死掉一段的行为不是这次改动引进的，改动前也一样，只是以前的注释把它
 * 说轻了。
 */

const KEY = 'apiBase';

let cache = '';
let token = '';
let instanceId = '';
let loaded: Promise<void> | null = null;

function ensureLoaded(): Promise<void> {
  if (!loaded) {
    loaded = Preferences.get({ key: KEY })
      .then(({ value }) => {
        if (value?.startsWith('{')) {
          const saved = JSON.parse(value) as { url?: unknown; token?: unknown; instanceId?: unknown };
          if (typeof saved.url === 'string' && typeof saved.token === 'string') {
            cache = saved.url;
            token = saved.token;
            instanceId = typeof saved.instanceId === 'string' ? saved.instanceId : '';
          }
        } else {
          cache = value ?? '';
        }
      })
      // 读取本身失败（插件在这个环境里跑不起来之类）就当没配过处理——
      // cache 保持初始的空字符串，等同于「没配过 base」，桌面默认走的
      // 正好就是这条路。
      .catch(() => {});
  }
  return loaded;
}
void ensureLoaded();

export function getApiBase(): string {
  return cache;
}

export function getDeviceToken(): string {
  return token;
}

/** 配对凭据拼成请求头，没有就是空对象——有凭据才带 `Authorization`，
 *  免得给不需要它的老服务递一个自己也不认得的值。`req()`、`subscribe()`、
 *  附件下载、`ServerSetup.tsx` 的测试连接共用这一处拼法。 */
export function deviceHeaders(credential = token): Record<string, string> {
  return credential ? { authorization: `Bearer ${credential}` } : {};
}

export function getInstanceId(): string {
  return instanceId;
}

function saveApiBase(url: string, token: string, instanceId: string): Promise<void> {
  const value = token || instanceId ? JSON.stringify({ url, token, instanceId }) : url;
  return Preferences.set({ key: KEY, value });
}

export function setApiBase(url: string, credential = '', id = ''): Promise<void> {
  cache = url.trim().replace(/\/+$/, '');
  token = credential.trim();
  instanceId = id;
  return saveApiBase(cache, token, instanceId);
}

/** 「服务地址」表单保存走这里（测试连接拿到 `instanceId` 才算数）。地址末尾的斜杠
 *  在这里归一化——不归一化会拼出 `//api/tasks`（`req()` 只负责拼 base + path，两边
 *  都以为对方管斜杠）。地址没变时沿用已经绑定的实例；**地址变了就清掉**——同一个
 *  地址后面站的是不是原来那台服务，只有下一次健康检查才知道，先当没绑。 */
export function saveConnection(url: string, credential: string, id: string): Promise<void> {
  const normalized = url.trim().replace(/\/+$/, '');
  return saveApiBase(normalized, credential.trim(), id || (cache === normalized ? instanceId : ''));
}

/**
 * 把「连上的这台」跟本地存的那台对上：对得上返回 `true`，对不上 `false`。
 *
 * 三种情况逐条看：地址已经被换掉（`base !== cache`）或者存的实例 id 跟探测到的
 * 不一致 → 不算连上；探测没带 `instanceId`（老服务，健康检查不回这个字段）
 * 或者本地早就绑过一台 → 直接认；本地还没绑过而服务报了 id → 把这台绑上，
 * 落盘之后再看一眼地址有没有在 `await` 期间被改掉（被改掉就不认）。
 *
 * 为什么要绑：手机上的离线缓存和脏集是按实例分键的（`localStore.ts` 的
 * `scopedKey`），连着另一台服务时把上一台的本地数据当成它的会直接串味。
 */
export async function confirmInstance(base: string, id: string): Promise<boolean> {
  if (base !== cache || (instanceId && instanceId !== id)) return false;
  if (!id || instanceId) return true;
  await saveApiBase(cache, token, id);
  if (base !== cache || (instanceId && instanceId !== id)) return false;
  instanceId = id;
  return true;
}

/**
 * 等真正从 `Preferences` 里加载出来的值就绪。幂等：不管调用几次，都是同一个
 * `ensureLoaded()` 发起的那一趟读取。
 *
 * **生产上两个调用点**：`main.tsx` 在 `createRoot()` 之前 `await` 一次，让首屏
 * 渲染时 `getApiBase()`/`getDeviceToken()`/`getInstanceId()` 读到的都是落盘的
 * 那份（不然 `subscribe()` 会把空 base 焊进 `EventSource` 的 URL，见上面模块
 * 注释那段）；`dataSource.ts` 的 `probeOnline()` 探测之前也等一次，不然
 * 「连不连得上」会拿空 base 去问。**测试也用**（`apiBase.test.ts` 的冷启动那组、
 * `ServerSetup.test.tsx`）：`ensureLoaded()` 是这个文件唯一有异步时序的地方，
 * 冷启动那条测试需要一个口子等它落定，没有它就只能去赌 `await` 几拍微任务。
 * 原来那个调用方（App.tsx 判「要不要弹整页 ServerSetup」）连同那面墙一起删了。
 */
export function apiBaseReady(): Promise<void> {
  return ensureLoaded();
}
