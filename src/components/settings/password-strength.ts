/**
 * 密码强度评估与客户端输入校验模块，由学生端修改密码页与管理员控制台修改密码弹窗共用。
 *
 * 本模块提供三部分能力：
 * 1. 密码强度评估（passwordStrength）：仅作为交互参考提示，不直接阻止提交；
 * 2. 输入字符过滤（allowedChars）与提交前客户端前置校验（passwordRejected）：规则与服务端
 *    check_password_policy 密码策略限制保持一致。
 *
 * 强度评分基于 zxcvbn-ts（Dropbox zxcvbn 的 TypeScript 实现），结合常见弱口令词典、英文与中文词表、
 * 姓名、拼音及键盘序列、重复字符、日期、字符替换（l33t）等模式估算猜测次数，原始分值 0 至 4 映射为四档
 * （0 为太弱，1 为弱，2 为一般，3 与 4 为强）。评估按信息熵估算，不单纯按字符长度机械分档。
 *
 * 评估词典体积较大，采用动态 import 按需加载，仅在进入修改密码视图时异步拉取，不计入首屏构建包。
 *
 * 为避免前端强度提示与服务端密码策略限制冲突，以下三种服务端必然拒绝的情形直接评为最低档「太弱」：
 * 长度不足 6 位、包含当前用户名、命中弱口令拒绝名单。
 */

import type {ZxcvbnFactory} from '@zxcvbn-ts/core';

export type StrengthScore = 0 | 1 | 2 | 3;

/**
 * 弱口令拒绝名单：命中项在强度评估中直接判为最低档，并在表单提交前由客户端前置校验拦截。
 * 词表需与 server/src/server/auth/passwords.py 中的 _WEAK_PASSWORDS 保持同步。
 */
const WEAK_PASSWORDS: ReadonlySet<string> = new Set([
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  '111111',
  '000000',
  '666666',
  '888888',
  'password',
  'passw0rd',
  'abc123',
  'a123456',
  '123abc',
  'qwerty',
  'qwertyuiop',
  '123123',
  '112233',
  'admin123',
  'iloveyou',
]);

/** 判断密码是否命中弱口令拒绝名单（忽略大小写，与服务端校验规则一致）。 */
export function isWeakPassword(password: string): boolean {
  return WEAK_PASSWORDS.has(password.toLowerCase());
}

/**
 * 过滤密码框输入，仅保留不含空格的可打印 ASCII 字符（0x21 至 0x7E）：
 * 空格、中文字符、Emoji 与全角符号在输入阶段直接剔除，避免因输入法未切换或粘贴带入无关字符而频繁报错。
 * 服务端 check_password_policy 实施相同的字符集密码策略限制。
 *
 * 修改密码表单中的旧密码框同样应用此过滤：已存储的合规密码均不含空格与非 ASCII 字符；
 * 登录表单的密码框则不做字符过滤，以便原样匹配各类历史密码。
 */
export function allowedChars(value: string): string {
  return value.replace(/[^\x21-\x7E]/g, '');
}

/** 密码最大长度限制，与服务端 check_password_policy 保持一致。 */
export const MAX_PASSWORD_LENGTH = 128;

/** 客户端前置校验未通过的原因标识，对应 auth 国际化域中的本地化错误文案键。 */
export type PasswordRejection = 'tooShort' | 'tooCommon';

/**
 * 提交前的客户端前置校验：校验条件与服务端 check_password_policy 严格一致
 * （前后端职责划分见 docs/ACCOUNT_MANAGEMENT.md；本地可判定的不合规输入先行拦截以减少无效请求，
 * 服务端仍会执行完整校验）。空格与非 ASCII 字符已在输入时由 allowedChars 剔除；
 * 密码包含用户名的规则统一交由服务端校验并返回提示。
 *
 * 最小长度按账号角色区分：学生账号（chat）为 6 位，管理员账号（admin）为 8 位，
 * 与服务端 min_length_for_role 一致，由调用方传入。
 *
 * 函数返回结构化的拒绝原因标识，由调用方读取 i18n auth 域的三语词条
 * （passwordTooShort / passwordTooCommon）并通过 format 填入 {min} 与 {max} 参数。
 */
export function passwordRejected(password: string, minLength: number): PasswordRejection | null {
  if (password.length < minLength || password.length > MAX_PASSWORD_LENGTH) {
    return 'tooShort';
  }
  if (isWeakPassword(password)) {
    return 'tooCommon';
  }
  return null;
}

/**
 * 常见无声调拼音密码补充词表，用于弥补官方 language-zh 词典仅收录带声调拼音（如 wǒ、nǐ）
 * 而无法匹配实际无声调连写输入的局限（例如未补充时 woaini1314 会被高估为高强度）。
 * 词条按常见程度由高到低排列，越靠前估算的猜测次数越低；选词涵盖常见中文弱口令统计、
 * 拼音密码研究词表（如 woaini、mima、baobei、haha）及学生群体常用拼音组合。
 */
const PINYIN_COMMON = [
  'woaini',
  'woaini1314',
  'woaini520',
  '5201314',
  '1314520',
  '5211314',
  '520',
  '1314',
  '7758521',
  'aini',
  'woai',
  'mima',
  'wodemima',
  'wodemingzi',
  'mingzi',
  'woshishui',
  'baobei',
  'qinai',
  'qinaide',
  'laopo',
  'laogong',
  'nihao',
  'haha',
  'hahaha',
  'hehe',
  'xixi',
  '2333',
  '666',
  '886',
  '9494',
  'xiaoming',
  'xiaohong',
  'xiaogang',
  'xiaoli',
  'xiaohua',
  'xiaobai',
  'xiaohuang',
  'dahuang',
  'gougou',
  'maomi',
  'xiaomao',
  'xiongmao',
  'meinv',
  'shuaige',
  'baba',
  'mama',
  'yeye',
  'nainai',
  'gege',
  'jiejie',
  'didi',
  'meimei',
  'laoshi',
  'tongxue',
  'pengyou',
  'zuoye',
  'kaoshi',
  'xuexi',
  'shangxue',
  'youxi',
  'wangzhe',
  'rongyao',
  'wangzherongyao',
  'hepingjingying',
  'jingying',
  'kuaile',
  'kaixin',
  'gaoxing',
  'keai',
  'xihuan',
  'shengri',
  'xinnian',
  'shengrikuaile',
  'xinniankuaile',
  'zhongguo',
  'beijing',
  'shanghai',
  'guangzhou',
  'xianggang',
  'chifan',
  'shuijiao',
];

let checker: ZxcvbnFactory | null = null;
let loading: Promise<void> | null = null;

/** 异步加载词典并初始化评估器实例。具有幂等性，并发或重复调用共用同一加载 Promise。 */
export function loadPasswordStrength(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      try {
        const [core, common, en, zh] = await Promise.all([
          import('@zxcvbn-ts/core'),
          import('@zxcvbn-ts/language-common'),
          import('@zxcvbn-ts/language-en'),
          import('@zxcvbn-ts/language-zh'),
        ]);
        checker = new core.ZxcvbnFactory({
          dictionary: {
            ...common.dictionary,
            ...en.dictionary,
            ...zh.dictionary,
            'pinyin-common': PINYIN_COMMON,
          },
          graphs: common.adjacencyGraphs,
        });
      } catch (error) {
        // 动态分包加载期间若发生网络中断等错误，重置 loading 状态以便下次挂载时重试。
        loading = null;
        throw error;
      }
    })();
  }
  return loading;
}

/** 返回评估器词典是否已加载就绪，供组件作为初始状态读取，避免已加载后再次等待。 */
export function passwordStrengthReady(): boolean {
  return checker !== null;
}

/**
 * 计算密码强度档位（0 至 3）；词典尚未加载完成且未命中基础拒绝规则时返回 null。
 * 用户名会一并传入 zxcvbn 的 userInputs，使包含用户名的密码片段降低得分。
 */
export function passwordStrength(password: string, username: string | null): StrengthScore | null {
  if (password === '') {
    return 0;
  }
  // 未满足服务端密码策略限制的输入直接返回最低档 0，无需等待词典加载，避免评分高于实际可用性。
  if (password.length < 6) {
    return 0;
  }
  const named = username !== null && username !== '';
  if (named && password.toLowerCase().includes((username ?? '').toLowerCase())) {
    return 0;
  }
  if (isWeakPassword(password)) {
    return 0;
  }
  if (checker === null) {
    return null;
  }
  const score = checker.check(password, named ? [username ?? ''] : []).score;
  if (score >= 3) {
    return 3;
  }
  if (score === 2) {
    return 2;
  }
  if (score === 1) {
    return 1;
  }
  return 0;
}
