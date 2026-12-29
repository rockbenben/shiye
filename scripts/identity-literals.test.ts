import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows 的 toast 通知认 AppUserModelID（AUMID）。它在这个仓库里写了**两份**：
// electron-builder.yml 的 `appId`（打包时写进开始菜单快捷方式），和 main.ts 里
// 显式的 `app.setAppUserModelId(...)`（兜住「从安装目录直接双击 exe」和开发模式，
// 那两条路快捷方式覆盖不到）。main.ts 那段注释自己就写着「字面量跟
// electron-builder.yml 的 appId 保持一致」——**但在这个文件之前，没有任何东西
// 守着这句话**。
//
// 两份对不上的表现，是这个仓库最怕的那种：**不报错、不红、什么都不说**。
// Windows 拿着一个它不认识的 AUMID，把 toast 直接吞掉；开发机上多半照常弹
// （开发模式走的是另一条路），只有装过 NSIS 版的那台机器上「到点提醒我」静默失效。
// 改包名（com.qingwhat.todo → com.rockbenben.shiye 那次）正是会把两份撞散的事件，
// 而当时两处一个在 .yml、一个在 .ts，改漏一个 tsc 和全部测试都不会吭声。
//
// **只守这一条。** 安卓那边的 applicationId / package_name / custom_url_scheme
// 跟 Electron 的 appId 恰好是同一个字符串，但那是两个平台各自的身份，没有
// 「必须相等」这回事，硬绑上会在以后想给安卓单独换包名时假红。
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts: string[]) => readFileSync(join(repoRoot, ...parts), 'utf8');

// 先剥注释再匹配。main.ts 那段注释**逐字写着** `appId: com.rockbenben.shiye`，
// 不剥的话「代码被删光、注释还留着」会绿——share-target 那批一次撞出四例
// 「注释里含有断言要找的串」，这是同一个形状，不再踩第二遍。
//
// 抽成函数而不是每处抄一遍那两条 `.replace`：这个文件是「身份字面量对」的登记处，
// 现在十来对、以后还会加，抄第三遍的那次必然会漏掉其中一半（漏掉块注释那条的话，
// 断言就会去匹配文档注释里的示例字符串，照样绿）。
// 行注释那条的 `(^|[^:])` 不能省：不带它的话 `//` 会在 `http://localhost` 中间
// 命中，把那一行的后半截当成注释删掉。实测 main.ts 里有两行真的被这么截过——
// `const URL = \`http://localhost:${PORT}\`;`（`main.ts` 里那个 `const URL` 那行）
// 和 `${PROTOCOL}://`（`main.ts` 里那行「注册协议 ${PROTOCOL}:// 失败」的报错）。
// 现在还没造成假绿，纯粹是运气：下面三条断言要找的串恰好都在别的行上。哪天有人
// 在含 `://` 的那一行上加一条断言、或者把字面量挪过去，这个守卫就会**静默变哑**
// ——而它存在的全部意义就是在改名漏改时叫一声。
//
// ponytail: 只挡 `scheme://` 这一类，不做真正的词法扫描。天花板是字符串字面量
// 里**不跟在冒号后面**的双斜杠（`const s = 'a // b'`）照样会被误删——这个仓库
// 现在一处都没有，真出现了再说。
//
// 兄弟文件 `share-target-wired.test.ts` 的 `stripJavaComments` 是同一份实现，
// **那边不用跟着改**：它剥的是 android/ 下那几个 .java，实测一行含 `://` 的
// 代码都没有。为一个不存在的复用把两份抽成公共 helper，反而是多一处要维护的东西。
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const main = stripComments(read('desktop', 'src', 'main.ts'));
const yml = read('desktop', 'electron-builder.yml').replace(/^\s*#.*$/gm, '');

// 按顶级块切开（行首无缩进的 `xxx:`）。artifactName 那一对要按块取：
// win / mac / linux 三个块里各有一条，跨块的宽正则会把它们串成一条。
const ymlSections = (() => {
  const marks = [...yml.matchAll(/^(\w[\w-]*):\s*$/gm)];
  return Object.fromEntries(
    marks.map((m, i) => {
      const start = (m.index ?? 0) + m[0].length;
      const end = i + 1 < marks.length ? marks[i + 1]!.index ?? yml.length : yml.length;
      return [m[1], yml.slice(start, end)];
    })
  ) as Record<string, string>;
})();

it('main.ts 的 AUMID 跟 electron-builder.yml 的 appId 是同一个字符串', () => {
  const calls = [...main.matchAll(/app\.setAppUserModelId\('([^']+)'\)/g)];
  // 引号可有可无：`appId: "com.x.y"` 和 `appId: com.x.y` 在 YAML 里是同一个值。
  // 第一版没吃掉引号，加引号这种纯改写会**假红**——守卫在没出事的时候叫，
  // 跟它在出事的时候不叫一样会被人关掉。
  const ids = [...yml.matchAll(/^appId:\s*["']?([^"'\s]+)["']?\s*$/gm)];

  // **两个都要先断“真的找到了”。** 少了这两条，正则哪天匹配不上（函数改名、
  // yml 换成引号包起来的写法、文件被清空），两边都是 undefined，
  // `toBe` 直接绿——这条守卫会在它最该说话的那一刻变哑。
  expect(calls).toHaveLength(1);
  expect(ids).toHaveLength(1);

  expect(calls[0][1]).toBe(ids[0][1]);
});

// 第二对：`%APPDATA%` 下的目录名，同样写了两份。
//
// - `server/src/store.ts` 的 `deviceConfigPath()` 拼 `<平台惯例位置>/<名字>/device.json`
// - `desktop/src/main.ts` 的 `const USER_DATA_DIR = join(app.getPath('appData'), <名字>)`
//
// Electron 的 userData 默认按 `productName`（办事师爷）算，那句 setPath 存在的
// 全部意义就是把它拉到跟设置同一个目录里去——**两份飘了，%APPDATA% 下就会并排
// 躺着两个文件夹**（一个装设置、一个装桌面版的任务数据），看着像装了两个应用。
// 不报错、不红，只有打开资源管理器翻到那一层才看得见。
const store = stripComments(read('server', 'src', 'store.ts'));

it('设置目录名跟 Electron 的 userData 目录名是同一个字符串——%APPDATA% 下只该有一个文件夹', () => {
  // store.ts 那行长这样：join(APPDATA || XDG || ~/.config, 'shiye', 'device.json')
  const cfg = [...store.matchAll(/,\s*'([^']+)',\s*'device\.json'\)/g)];
  // main.ts 那行长这样：const USER_DATA_DIR = join(app.getPath('appData'), 'shiye')
  const ud = [...main.matchAll(/USER_DATA_DIR\s*=\s*join\([^,]+,\s*'([^']+)'\)/g)];

  // 同上：两侧都要先断“真的匹配到了”，否则正则一失效就是 undefined === undefined。
  expect(cfg).toHaveLength(1);
  expect(ud).toHaveLength(1);

  expect(cfg[0][1]).toBe(ud[0][1]);

  // 算出来的目录还得**真的设进去**。只比字面量的话，`app.setPath` 那一行被删掉
  // （或者改成设别的 name）这条守卫照样绿，而那正是「%APPDATA% 下又变回两个
  // 文件夹」最省事的走法。
  expect(main).toMatch(/app\.setPath\('userData',\s*USER_DATA_DIR\)/);
});

/**
 * 剥注释这一步自己也要有人守。
 *
 * 上面每一条断言都建立在「stripComments 只删掉注释、不碰代码」这个前提上，而这个
 * 前提破过一次：行注释那条正则原来是裸的 `/\/\/.*$/gm`，会在 `http://` 中间命中，
 * 把 main.ts 里两行代码的后半截当注释删掉。当时没红，是因为要找的串恰好都在别的
 * 行上——这种「靠运气绿着」的状态没有任何东西拦得住它变成真的假绿。
 *
 * 判据不写「某一行必须原样保留」（那样每次改 main.ts 都要回来改测试），而是
 * 「删掉的必须只有注释」：URL 里的双斜杠还在、块注释符号没有落单残留。
 */
it('stripComments 只删注释，不咬代码里的 `://`', () => {
  const raw = read('desktop', 'src', 'main.ts');
  const stripped = stripComments(raw);

  // 原始文件里确实存在含 `://` 的代码行——先钉住这个前提，不然哪天那两行没了，
  // 下面那条断言会变成一句永远成立的废话。
  expect(raw, 'main.ts 里应当有含 :// 的代码').toMatch(/:\/\//);
  // 剥完之后它还在：说明 `//` 那条规则没把 URL 从中间劈开。
  expect(stripped, 'stripComments 把代码里的 :// 一起吃掉了').toMatch(/:\/\//);

  // 块注释成对剥干净，没有落单的 /* 或 */ 残留——有残留就说明非贪婪匹配跨过了
  // 一段本该保留的代码，那种破坏比截断半行更难察觉。
  expect(stripped.match(/\/\*/g) ?? [], '剥完还剩下 /*').toHaveLength(0);
  expect(stripped.match(/\*\//g) ?? [], '剥完还剩下 */').toHaveLength(0);

  // 注释确实被删了（上限断言）：main.ts 的注释里逐字写着 appId，不剥的话
  // 上面第一条断言会因为「注释里那句」而假绿，那正是 stripComments 存在的理由。
  expect(raw).toContain('appId: com.rockbenben.shiye');
  expect(stripped, '注释根本没被剥掉').not.toContain('appId: com.rockbenben.shiye');
});

/**
 * 第三对：**界面上写给用户看的那两个数据路径**，跟 `store.ts` 的 `paths()`。
 *
 * `BoardErrorBoundary` 存在的全部意义是「看板崩了，告诉他去哪个文件里找」。它把
 * 路径**渲染出来**，而路径的正本在 `store.ts` 的 `paths()`——两处手写，没人守。
 *
 * 已经飘过一次，而且飘的方向最糟：存储从早年那两份 `data/tasks.json` /
 * `data/inbox.json` 搬成了「一个实体一个文件」的目录（`data/tasks/`、`data/inbox/`），
 * 界面上那句话没跟着改。**照它去找的人什么也找不到**，比不提示更糟；而这个组件
 * 平时不出现，坏了也没有任何东西会叫。
 *
 * **判据不是「这个目录在磁盘上存在」**：`data/` 整个是 gitignore 的运行时数据，
 * 全新克隆里一个文件都没有，拿存在性当判据的守卫会在 CI 上假红——守卫在没出事的
 * 时候叫，跟它在出事的时候不叫一样会被人关掉（同上面 appId 那条的教训）。
 * 判据是**这两个名字来自 `paths()`，而且界面把它们写成目录（带结尾斜杠）**。
 */
const boundary = stripComments(read('web', 'src', 'components', 'BoardErrorBoundary.tsx'));

it('错误提示里的数据路径来自 store.ts 的 paths()，而且写成目录不是单文件', () => {
  // paths() 那几行长这样：  tasks: join(dataDir(), 'tasks'),
  const dirs = [...store.matchAll(/^\s{2}(\w+): join\(dataDir\(\), '([^']+)'\),$/gm)].map((m) => m[2]);
  // 先钉前提：正则匹配不上时下面会变成「空集合里的每一个都合格」那种永远成立的废话。
  expect(dirs).toContain('tasks');
  expect(dirs).toContain('inbox');

  // 界面里 <code>…</code> 包着的、形如 data/xxx 的那几处。
  const shown = [...boundary.matchAll(/<code>data\/([A-Za-z0-9_.-]*)\/?<\/code>/g)].map((m) => m[1]);
  expect(shown.length, '界面上一个数据路径都没找到——组件改写过的话这条守卫要跟着改').toBeGreaterThan(0);

  for (const name of shown) {
    expect(dirs, `界面上写着 data/${name}，而 paths() 里没有这个目录`).toContain(name);
  }

  // **写成目录**：`data/tasks/` 而不是 `data/tasks.json`。少了这条，搬回单文件
  // 名字照样对得上，而那正是上次飘的形状。
  for (const name of shown) {
    expect(boundary, `data/${name} 该带结尾斜杠，表示它是一个目录`).toContain(`<code>data/${name}/</code>`);
  }
  expect(boundary, '界面上不该再出现早年那种单文件路径').not.toMatch(/data\/(tasks|inbox)\.json<\/code>/);
});

/**
 * 第四对：**Node 的最低版本，写了五份**。
 *
 * - `package.json` 的 `engines.node`（对外声明的下限）
 * - `.github/workflows/ci.yml` 的 `node-version`（CI 实际跑的那个）
 * - `README.md`「上手」那句「要 Node N 以上」（照着装的人只看这句）
 * - `scripts/msg/no-node.txt`（**没装 Node** 时双击启动脚本弹的那句）
 * - `scripts/msg/ended.txt`（服务异常退出时提示「常见原因是 Node 版本太老」那句）
 *
 * 已经飘过两次：先是 `engines`/CI 是 24 而 README 写着 20.19（于是有了这条守卫）；
 * 后来 `no-node.txt` 和 `ended.txt` **又**停在 20.19——那两个文件当时不在扫描范围里。
 * 五份都是手写的，改一处不会有任何地方吭声。
 *
 * **关于后果，别照抄一句不准确的话。** 这里原来写着「照 README 装 Node 20 的人，
 * `npm ci` 当场被 engines 拒掉」——实测不是：`npm ci` 在默认配置下只打一行
 * `npm warn EBADENGINE` 然后照常装完、退出码 0（隔离目录里用 `engines: >=99.0.0`
 * 验过）。**npm 不强制根包的 `engines`**，只有 `.npmrc` 里写了 `engine-strict=true`
 * 才会硬拒，而本仓库没有 `.npmrc`。
 * 真正会坏的是**跑起来之后**：工具链里最紧的是 `jsdom`（`^22.22.2 || ^24.15.0 || >=26`），
 * 其次是 `vite`/`rolldown`/`@vitejs/plugin-react`（`^20.19.0 || >=22.12.0`）和
 * `electron`（`>=22.12.0`）。所以照着 20.19 装的人**装得上、构建得过**，
 * 但 `npm test` 会被 jsdom 的 engines 顶掉——而他刚看到的那条警告不会告诉他这件事。
 *
 * 两个 `msg/*.txt` 比上面三处更要紧：上面三处是给开发者和 CI 看的，
 * 这两个是**装机第一步**弹给一个还没装 Node 的人看的。
 */
it('Node 最低版本：package.json / CI / README / 两句启动提示，五处说的是同一个大版本', () => {
  const pkg = JSON.parse(read('package.json')) as { engines?: { node?: string } };
  const want = /(\d+)/.exec(pkg.engines?.node ?? '')?.[1];
  expect(want, 'package.json 里没有 engines.node').toBeTruthy();

  const ci = read('.github', 'workflows', 'ci.yml');
  const ciVers = [...ci.matchAll(/node-version:\s*'?(\d+)/g)].map((m) => m[1]);
  expect(ciVers.length, 'ci.yml 里没找到 node-version').toBeGreaterThan(0);
  for (const v of ciVers) expect(v, 'CI 的 node-version 跟 engines 对不上').toBe(want);

  const readme = read('README.md');
  const said = [...readme.matchAll(/要 Node (\d+)/g)].map((m) => m[1]);
  expect(said.length, 'README 里没找到「要 Node N 以上」那句——改写了就把这条守卫的锚点一起改').toBe(1);
  expect(said[0], 'README 说的 Node 版本跟 engines 对不上——照它装的人第一步就被 npm 拒').toBe(want);

  // 启动脚本弹给用户的那两句。**按「N[.N] 以上」这个形状抓**——两个文件里
  // 那句的自然写法就是这样，改写了措辞就把锚点一起改（`toBeGreaterThan(0)`
  // 会先叫一声，不会静默变哑）。
  // 小数部分可选：README 那句是「要 Node 26 以上」（只写大版本），而这两句
  // 原来写的是「20.19 以上」（带小版本）——两种都得抓得住，否则把其中一种
  // 改成另一种写法时，这条断言会**因为抓不到而变哑**（`vers.length` 归零）。
  for (const file of ['no-node.txt', 'ended.txt']) {
    const msg = read('scripts', 'msg', file);
    const vers = [...msg.matchAll(/(\d+)(?:\.\d+)? 以上/g)].map((m) => m[1]);
    expect(vers.length, `scripts/msg/${file} 里没找到「N[.N] 以上」那句——改写了就把这条守卫的锚点一起改`).toBeGreaterThan(0);
    for (const v of vers) expect(v, `scripts/msg/${file} 说的 Node 版本跟 engines 对不上`).toBe(want);
  }
});

/**
 * 第五对：**产物文件名**，跟「两份必须相等」这个形状不同——是**三份都必须满足
 * 一个外部系统的硬约束**。
 *
 * `desktop/electron-builder.yml` 里 win / mac / linux 各有一条 `artifactName`，
 * 加上顶层 `nsis:` 块里那一条（Windows 的安装器），README 和
 * `desktop/冒烟清单.md` 抄的是同一套名字。
 *
 * 硬约束来自 GitHub：**它会把非 ASCII 从 Release 资产名里抹掉。** v0.1.2 是第一次
 * 真发出 Release（之前两次只有 upload-artifact，Releases 页面是空的），
 * electron-builder 打出来的是 `办事师爷-0.1.2-win.zip`（`sanitizedProductName`
 * 原样返回中文，不是 builder 在动手），softprops 的日志也逐字打出了中文，
 * 但传上去变成 `-0.1.2-win.zip`——前缀四个字和 ` Setup ` 里的两个空格都没了，
 * 于是安装包叫 `Setup.0.1.2.exe`，一个 148 MB、看不出是哪个应用的包。
 * 把它改回 `${productName}` 这种「读起来更友好」的写法没有任何一步会报错，
 * 所以下面钉死是 ASCII。
 *
 * 同一节的第二条硬约束跟 GitHub 无关，是 electron-builder 自己的行为：
 * `artifactName` **逐字照抄**，缺了 `.${ext}` 产物就真的没有扩展名。v0.1.3 试过：
 * 写 `shiye-${version}-win` 之后 builder 打出 `file=desktop\release\shiye-0.1.3-win`，
 * 7za 直接 `System ERROR: The parameter is incorrect.`；linux 那份连
 * `*.AppImage` 都匹配不到，`if-no-files-found: error` 杀掉 ubuntu job；mac 上更隐蔽，
 * zip 和 dmg 写的是同一个路径、dmg 把 zip 盖掉，`Pattern 'desktop/release/*.zip'
 * does not match any files`，两份 zip 静默丢失而 job 还是绿的。默认 pattern 是带
 * `.${ext}` 的，所以只有「自己写了 artifactName」时才会踩——下面钉死必须带。
 *
 * 第三条约束是命名本身要分得出东西：v0.1.3 实际发出去的是 `shiye-0.1.3-win.exe`
 * 和 `shiye-0.1.3-win.zip`，**只差扩展名**——而一个是安装向导、一个是解压即用，
 * 同一个版本的两种不同用法被写成了「同一份文件、两种格式」。安装器的名字改带
 * `-setup`，`Setup` 是 electron-builder 自己默认 pattern 里的词。它写在顶层
 * `nsis:` 块而不是 `win:` 块里，所以这个文件要多读一个块——`win` 那条只管 zip。
 */
it('artifactName（win / mac / linux / nsis）都是纯 ASCII、不用 ${productName}、而且自带 .${ext}', () => {
  const sections: Record<'win' | 'mac' | 'linux' | 'nsis', { name: string; body: string }> = {} as never;

  for (const k of ['win', 'mac', 'linux', 'nsis'] as const) {
    const body = ymlSections[k];
    expect(body, `${k} 块在 electron-builder.yml 里找不到`).toBeTruthy();
    // 两侧都要先断「真的匹配到了」：正则一旦失效，后面的 toMatch / toContain
    // 拿到 undefined 会抛错信息，但断言本身会先绿——同上面 appId 那条的教训。
    const m = body!.match(/^\s{2}artifactName:\s*(\S+)\s*$/m);
    expect(m, `${k} 块里没有 artifactName`).toBeTruthy();
    sections[k] = { name: m![1], body: body! };
  }

  for (const [k, { name }] of Object.entries(sections)) {
    expect(
      name,
      `${k} 的 artifactName 带非 ASCII——GitHub 会把它从资产名里抹掉（v0.1.2 的事故）`
    ).toMatch(/^[ -~]*$/);
    expect(name, `${k} 用了 \${productName}，它展开成 productName（办事师爷）`).not.toContain('${productName}');
    expect(name, `${k} 的 artifactName 里出现了 \${productName} 展开成的 productName 本身`).not.toContain('办事师爷');
    // 缺了 `.ext` 时产物没有扩展名，上传的 glob（`*.exe` / `*.zip` / `*.dmg` /
    // `*.AppImage`）一个都匹配不到——v0.1.3 那次 mac 的两份 zip 就这么丢的，
    // 而且那个 job 是绿的。钉在末尾：写在中间（`shiye-${ext}-…`）等于没写。
    expect(name, `${k} 的 artifactName 没以 .\${ext} 收尾——artifactName 是逐字照抄的`).toMatch(/\.\$\{ext\}$/);
  }

  // 出多份架构的平台，名字里必须自己带 ${arch}：用户指定了 artifactName 之后
  // `isUserForced` 为真，builder 不再自动补架构后缀（platformPackager.js 的
  // expandArtifactNamePattern 那句 `!isUserForced && …`）。v0.1.2 那次 x64 的
  // dmg 只有版本号、arm64 的带 `-arm64`，两个 dmg 分不出哪个是哪个。
  for (const [k, { name, body }] of Object.entries(sections)) {
    const archs = [...body.matchAll(/^\s*arch:\s*\[([^\]]+)\]/gm)]
      .map((m) => m[1].split(',').map((s) => s.trim()))
      .flat();
    if (new Set(archs).size > 1) {
      expect(name, `${k} 出了 ${archs.join(' / ')}，artifactName 必须带 \${arch}，否则产物同名互盖`).toContain('${arch}');
    }
  }

  // 免安装和安装两份的名字不能只差扩展名：拿掉 `.${ext}` 之后两者必须不相等。
  // 少了这条，把 `nsis.artifactName` 那行删掉就静默退回 v0.1.3 的 `-win.exe` /
  // `-win.zip`，而它存在的唯一理由就是这个区别。钉具体词而不是只比不等，是因为
  // 上面 `not.toBe` 允许「改成随便别的词」也通过，而 README 和冒烟清单抄的是
  // 这个具体拼写。
  const base = (n: string) => n.replace(/\.\$\{ext\}$/, '');
  expect(
    base(sections.nsis.name),
    '安装器和免安装版的名字去掉扩展名后一模一样——又变成只差扩展名了'
  ).not.toBe(base(sections.win.name));
  expect(
    sections.nsis.name,
    '安装器的名字里没有说明「这是安装包」的词（README / 冒烟清单抄的是 -setup.exe）'
  ).toContain('-setup');
});

it('README 和冒烟清单写的产物名不带中文，跟 artifactName 那套一致', () => {
  const readme = read('README.md');
  const smoke = read('desktop', '冒烟清单.md');
  const both = readme + '\n' + smoke;

  // v0.1.2 那个形状的旧名字，两份文档里都不该再出现。
  expect(both, '文档里还留着中文起头的产物名').not.toMatch(/办事师爷[- ]*<版本号>|办事师爷 ?Setup|办事师爷-0\.\d/);

  // 现在的名字得真的写进去——上面那条 not.toMatch 单独成立时，文档把这一节
  // 整个删掉也是绿的，而删掉就是「照文档装的人找不到包」。
  for (const want of [
    'shiye-<版本号>-win-x64.zip',
    'shiye-<版本号>-win-arm64.zip',
    'shiye-<版本号>-win-setup.exe',
    'shiye-<版本号>-mac-arm64.dmg',
    'shiye-<版本号>-linux-x86_64.AppImage',
    'shiye-<版本号>-linux-arm64.AppImage',
  ]) {
    expect(both, `文档里没写到 ${want} 这个名字`).toContain(want);
  }

  // Windows 两份的名字都得在 README 里真的写出来。上面的 toContain 只保证「出现过」，
  // 单独留着免安装那份、把安装那份删掉也还是绿的，而删掉就是照 README 装的人
  // 找不到安装器。
  expect(readme).toContain('shiye-<版本号>-win-x64.zip');
  expect(readme).toContain('shiye-<版本号>-win-setup.exe');
});

/**
 * 第六对：**publish 配置和 `--publish never` 是一套，拆哪个哪个当场出事。**
 *
 * 「builder 自己不发布」是桌面自动更新这一批的地基：publish 配置只为生成
 * `latest.yml` / `app-update.yml` 这两份元数据，上传永远归 release.yml 的单一
 * publish job（gh release）。
 * 当初隐式发布（builder 看见 git tag 自己冲上 GitHub 找 GH_TOKEN）把三个平台
 * 一起搞红过——包全打完了死在最后一步（yml 注释里记着），所以这条不能只靠自觉：
 * 脚本里的 flag 和 yml 里的配置缺任何一边，下一次打 tag 就复现那个事故。
 *
 * publish 三条断言匹配的是**剥注释后的** `yml`（文件顶部那个常量）——沿用本文件的
 * 既有惯例：yml 注释里历史性地写着「推断出 github provider」这类话，整文件匹配会
 * 在配置块被删光、只剩注释时假绿，跟上面 appId 那条撞过的是同一个形状。
 */
it('dist:desktop 显式 --publish never，builder 不会自己冲上 GitHub', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  expect(pkg.scripts['dist:desktop']).toMatch(/electron-builder .*--publish never/);
});

it('builder 的 publish 指向的 owner/repo 就是仓库自己', () => {
  const repo = (JSON.parse(read('package.json')) as { repository: { url: string } }).repository.url;
  expect(repo).toBe('https://github.com/rockbenben/shiye.git');
  expect(yml).toMatch(/provider:\s*github/);
  expect(yml).toMatch(/owner:\s*rockbenben/);
  expect(yml).toMatch(/repo:\s*shiye/);
});

/**
 * 第七对：**应用版本号，四个 package.json 写着同一个数。**
 *
 * 这个仓库是 npm workspaces：根 `package.json` 管着三个工作区（server / web /
 * desktop），四个 package.json 各写了一份 `version`。**版本号是从发布流程里
 * 冒出来的**：产物叫 `shiye-<version>-win-setup.exe`，那个 `<version>` 来自
 * `desktop/package.json`（electron-builder 的 `app: desktop` 指的就是那个
 * 目录），而 Release 挂在 tag `v<version>` 上。
 *
 * 四份不一样的时候**没有任何一步会红**：npm 不管 workspace 之间的 version
 * 一致性（根包是 private，本来也不会被 publish 出去），electron-builder 只读
 * desktop 那一份，tag 是人手动打的。于是出现「仓库里写着 0.1.7、打出来的包叫
 * 0.1.6、Release 挂在 v0.1.7 上」——**自动更新就此废掉**：electron-updater
 * 读的是 latest.yml 里的版本号，装的机器拿它跟本机版本比，对不上就永远收不到
 * 更新，而且没有任何报错。
 *
 * `release.yml` 那条链现在反过来：`release-version.mjs resolve` 从 tag 取版本，
 * `apply` 在测试和打包前把它写进根及 server/web/desktop 清单与锁文件——**tag 是版本源**，
 * 仓库里写的那四个数与 tag 不一致并不拦发版，会被覆盖。但这条守的是**仓库状态**：
 * 四处版本号在提交之间就撞散了的话，标签、Release、产物会互相说谎（上面那段
 * 0.1.7/0.1.6 的事故就是这么来的），所以本地仍要它们四个一致。
 */
it('应用版本号：根 / server / web / desktop 四个 package.json 写的是同一个', () => {
  const files = ['package.json', 'server/package.json', 'web/package.json', 'desktop/package.json'];
  const versions = files.map((f) => {
    const v = (JSON.parse(read(...f.split('/'))) as { version?: string }).version;
    // 先断「真的读到了」——少了它，两边都是 undefined 时 toBe 直接绿，
    // 这条守卫会在它最该说话的那一刻变哑（同上面 appId 那对的写法）。
    expect(v, `${f} 里没有 version 字段`).toBeTruthy();
    return v!;
  });

  // 以 desktop 那份为准：**产物的名字是它定的**，其余三份跟着它。
  const want = versions[3]!;
  for (const [i, v] of versions.entries()) {
    expect(v, `${files[i]} 的 version 与 desktop/package.json（${want}）对不上`).toBe(want);
  }
});

it('injects the tag version into all Electron workspaces and their lockfile before packaging', () => {
  const release = read('.github', 'workflows', 'release.yml').replace(/\r\n/g, '\n');
  const { workspaces } = JSON.parse(read('package.json')) as { workspaces: string[] };
  const commands: string[][] = [];
  for (const name of ['validate', 'build']) {
    const job = release.split('\n  ' + name + ':\n')[1].split(/\n  \w+:/)[0];
    const apply = job.match(/run: node \.github\/scripts\/release-version\.mjs (apply electron .+)$/m);
    expect(apply, name).not.toBeNull();
    const args = apply![1].trim().split(/\s+/);
    expect(args.slice(2).sort(), name).toEqual([...workspaces].sort());
    expect(job.indexOf(apply![0])).toBeLessThan(job.indexOf('run: npm ci'));
    commands.push(args);
  }

  const fixture = mkdtempSync(join(tmpdir(), 'shiye-release-version-'));
  try {
    const releaseScript = join(repoRoot, '.github/scripts/release-version.mjs');
    const output = join(fixture, 'github-output');
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    // Simulate the tag event without creating or modifying a Git tag.
    execFileSync(process.execPath, [releaseScript, 'resolve', 'electron'], {
      cwd: repoRoot, env: { ...process.env, TAG: 'v9.8.7', GITHUB_REF_TYPE: 'tag', GITHUB_SHA: commit, GITHUB_OUTPUT: output },
    });
    const result = readFileSync(output, 'utf8');
    expect(result).toBe('version=9.8.7\ncommit=' + commit + '\n');
    const version = result.match(/^version=(.+)$/m)![1];

    writeFileSync(join(fixture, 'package.json'), JSON.stringify({name: 'fixture', version: '1.0.0', workspaces}));
    const packages: Record<string, {version: string}> = {'': {version: '1.0.0'}};
    for (const workspace of workspaces) {
      mkdirSync(join(fixture, workspace), {recursive: true});
      writeFileSync(join(fixture, workspace, 'package.json'), JSON.stringify({name: 'fixture-' + workspace, version: '1.0.0'}));
      packages[workspace] = {version: '1.0.0'};
    }
    writeFileSync(join(fixture, 'package-lock.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', lockfileVersion: 3, packages,
    }));
    for (const args of commands) {
      execFileSync(process.execPath, [releaseScript, ...args], {
        cwd: fixture, env: {...process.env, APP_VERSION: version},
      });
      const lock = JSON.parse(readFileSync(join(fixture, 'package-lock.json'), 'utf8'));
      expect(lock.version).toBe(version);
      for (const workspace of ['', ...workspaces]) {
        const pkg = JSON.parse(readFileSync(join(fixture, workspace, 'package.json'), 'utf8'));
        expect(pkg.version, workspace || 'root').toBe(version);
        expect(lock.packages[workspace].version, workspace || 'root lock').toBe(version);
      }
    }
  } finally {
    rmSync(fixture, {recursive: true, force: true});
  }
}, 20_000);
